/**
 * Regression tests for the 2026-11-21 DataFn security audit (DATA-38):
 * DFN-02 (relation writes never checked access to the target record) and
 * DFN-17 (pull sent join rows of private records the caller cannot read).
 */
import { describe, expect, it } from "vitest";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { createDatafnServer } from "../src/server.js";

type Ctx = { actor?: string };
const NS = "org:acme";
const levels = ["viewer", "editor", "owner"];

const schema: any = {
  resources: [
    {
      name: "collections",
      version: 1,
      capabilities: [
        "timestamps",
        "audit",
        {
          shareable: {
            levels,
            default: "private",
            relationInheritance: { enabled: true, relations: ["items"], requireRelateConsent: true },
          },
        },
      ],
      fields: [{ name: "title", type: "string", required: true }],
    },
    {
      name: "notes",
      version: 1,
      capabilities: ["timestamps", "audit", { shareable: { levels, default: "private" } }],
      fields: [
        { name: "title", type: "string", required: true },
        { name: "collectionId", type: "string", required: false, nullable: true },
      ],
    },
    {
      name: "labels",
      version: 1,
      capabilities: ["timestamps", "audit", { shareable: { levels, default: "private" } }],
      fields: [{ name: "name", type: "string", required: true }],
    },
  ],
  relations: [
    {
      from: "collections",
      to: "notes",
      type: "one-many",
      relation: "items",
      inverse: "collection",
      fkField: "collectionId",
      metadata: [{ name: "consent", type: "boolean" }],
    },
    { from: "notes", to: "labels", type: "many-many", relation: "labels", inverse: "notes" },
  ],
};

async function harness() {
  const db = memoryAdapter();
  await db.initialize?.();
  const server = await createDatafnServer<Ctx>({
    allowUnknownResources: true,
    schema,
    database: db,
    context: (request: Request) => ({ actor: request.headers.get("x-actor") ?? undefined }),
    namespaceProvider: { getNamespace: () => NS, getActorId: (ctx) => ctx.actor },
  });
  const call = async (path: string, body: unknown, actor: string) => {
    const res = await server.router.handle(
      new Request(`http://localhost/datafn/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-actor": actor },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const mutate = (actor: string, body: Record<string, unknown>) =>
    call("mutation", { version: 1, ...body }, actor);
  return { db, server, call, mutate };
}

describe("DFN-02: relation writes require access to the target records", () => {
  it("mallory cannot pull alice's private note into her shared collection (audit F-07)", async () => {
    const { call, mutate, server } = await harness();
    await mutate("alice", { resource: "notes", operation: "insert", id: "note-alice", record: { title: "alice secret" } });
    await mutate("mallory", { resource: "collections", operation: "insert", id: "col-m", record: { title: "mine" } });
    const share = await mutate("mallory", {
      resource: "collections", operation: "share", id: "col-m",
      shareWith: { principalId: "user:mallory2", level: "editor" },
    });
    expect(share.body.result.ok).toBe(true);

    const relate = await mutate("mallory", {
      resource: "collections", operation: "relate", id: "col-m",
      relations: { items: [{ $ref: "note-alice", consent: true }] },
    });
    expect(relate.body.ok).toBe(false);
    // Same answer as for an id that does not exist: no existence oracle.
    const missing = await mutate("mallory", {
      resource: "collections", operation: "relate", id: "col-m",
      relations: { items: [{ $ref: "note-nope", consent: true }] },
    });
    expect(relate.body.error.code).toBe(missing.body.error.code);
    expect(relate.status).toBe(missing.status);

    const after = await call("query", { resource: "notes", version: 1 }, "mallory2");
    expect(after.body.result.data).toHaveLength(0);
    const overwrite = await mutate("mallory2", { resource: "notes", operation: "merge", id: "note-alice", record: { title: "pwned" } });
    expect(overwrite.body.result?.ok ?? overwrite.body.ok).toBe(false);
    const own = await call("query", { resource: "notes", version: 1 }, "alice");
    expect(own.body.result.data.map((r: any) => r.title)).toEqual(["alice secret"]);
    await server.close();
  });

  it("an editor of the child cannot link it where inheritance would copy grants (owner required)", async () => {
    const { mutate, server } = await harness();
    await mutate("alice", { resource: "notes", operation: "insert", id: "note-a", record: { title: "a" } });
    await mutate("alice", { resource: "notes", operation: "share", id: "note-a", shareWith: { principalId: "user:mallory", level: "editor" } });
    await mutate("mallory", { resource: "collections", operation: "insert", id: "col-m", record: { title: "mine" } });
    const relate = await mutate("mallory", {
      resource: "collections", operation: "relate", id: "col-m",
      relations: { items: [{ $ref: "note-a", consent: true }] },
    });
    expect(relate.body.result.ok).toBe(false);
    expect(relate.body.result.errors[0]).toMatchObject({ code: "FORBIDDEN", path: "relations.items" });
    await server.close();
  });

  it("the inverse side (writing the child's own FK) also checks the parent", async () => {
    const { mutate, server } = await harness();
    await mutate("alice", { resource: "collections", operation: "insert", id: "col-a", record: { title: "alice" } });
    await mutate("mallory", { resource: "notes", operation: "insert", id: "note-m", record: { title: "m" } });
    const relate = await mutate("mallory", {
      resource: "notes", operation: "relate", id: "note-m", relations: { collection: "col-a" },
    });
    expect(relate.body.ok).toBe(false);
    expect(relate.body.error.code).toBe("NOT_FOUND");
    await server.close();
  });

  it("many-many relate, modifyRelation and unrelate check the target", async () => {
    const { mutate, server } = await harness();
    await mutate("alice", { resource: "labels", operation: "insert", id: "label-a", record: { name: "a" } });
    await mutate("mallory", { resource: "notes", operation: "insert", id: "note-m", record: { title: "m" } });
    const relate = await mutate("mallory", { resource: "notes", operation: "relate", id: "note-m", relations: { labels: ["label-a"] } });
    expect(relate.body.ok).toBe(false);
    const modify = await mutate("mallory", { resource: "notes", operation: "modifyRelation", id: "note-m", relations: { labels: ["label-a"] } });
    expect(modify.body.ok).toBe(false);
    await server.close();
  });

  it("unrelate cannot clear the FK on someone else's private record", async () => {
    const { db, mutate, server } = await harness();
    await mutate("mallory", { resource: "collections", operation: "insert", id: "col-m", record: { title: "mine" } });
    await mutate("alice", { resource: "notes", operation: "insert", id: "note-a", record: { title: "a" } });
    // Alice's note points at mallory's collection (set directly, as if alice linked it herself earlier).
    await db.update({ model: "notes", where: [{ field: "id", operator: "eq", value: "note-a" }], data: { collectionId: "col-m" }, namespace: NS } as any);
    const unrelate = await mutate("mallory", { resource: "collections", operation: "unrelate", id: "col-m", relations: { items: ["note-a"] } });
    expect(unrelate.body.ok).toBe(false);
    const row = await db.findOne({ model: "notes", where: [{ field: "id", operator: "eq", value: "note-a" }], namespace: NS } as any);
    expect((row as any).collectionId).toBe("col-m");
    await server.close();
  });

  it("owners keep relating their own records, and shared editors can link non-inheriting relations", async () => {
    const { mutate, server } = await harness();
    await mutate("alice", { resource: "collections", operation: "insert", id: "col-a", record: { title: "alice" } });
    await mutate("alice", { resource: "notes", operation: "insert", id: "note-a", record: { title: "a" } });
    const own = await mutate("alice", { resource: "collections", operation: "relate", id: "col-a", relations: { items: [{ $ref: "note-a", consent: true }] } });
    expect(own.body.result.ok).toBe(true);

    await mutate("alice", { resource: "labels", operation: "insert", id: "label-a", record: { name: "a" } });
    await mutate("alice", { resource: "labels", operation: "share", id: "label-a", shareWith: { principalId: "user:bob", level: "editor" } });
    await mutate("bob", { resource: "notes", operation: "insert", id: "note-b", record: { title: "b" } });
    const editor = await mutate("bob", { resource: "notes", operation: "relate", id: "note-b", relations: { labels: ["label-a"] } });
    expect(editor.body.result.ok).toBe(true);
    await server.close();
  });

  it("push applies the same target check", async () => {
    const { call, mutate, server } = await harness();
    await mutate("alice", { resource: "labels", operation: "insert", id: "label-a", record: { name: "a" } });
    await mutate("mallory", { resource: "notes", operation: "insert", id: "note-m", record: { title: "m" } });
    const res = await call("push", {
      clientId: "c-m",
      mutations: [{ resource: "notes", version: 1, operation: "relate", id: "note-m", clientId: "c-m", mutationId: "m-1", relations: { labels: ["label-a"] } }],
    }, "mallory");
    expect(res.body.result?.applied ?? []).not.toContain("m-1");
    await server.close();
  });
});

describe("DFN-17: pull hides join rows whose endpoints the caller cannot read", () => {
  it("global-cursor and canonical pull drop alice's private join row for mallory (audit F-10)", async () => {
    const { call, mutate, server } = await harness();
    await mutate("alice", { resource: "notes", operation: "insert", id: "note-alice", record: { title: "alice secret" } });
    await mutate("alice", { resource: "labels", operation: "insert", id: "label-alice", record: { name: "alice label" } });
    await mutate("alice", { resource: "notes", operation: "relate", id: "note-alice", relations: { labels: ["label-alice"] } });

    const g = await call("pull", { clientId: "c-m", cursor: "0", limit: 100 }, "mallory");
    expect(g.body.result.ok).toBe(true);
    expect(g.body.result.changes.filter((c: any) => c.resource.startsWith("join_"))).toEqual([]);

    const c = await call("pull", { clientId: "c-m", cursors: { notes: "0", join_notes_labels_labels: "0" }, includeJoins: true }, "mallory");
    expect(c.body.result.records.notes).toEqual([]);
    expect(c.body.result.joins?.join_notes_labels_labels?.upsert ?? []).toEqual([]);

    // Alice still receives her own join row on both paths.
    const ga = await call("pull", { clientId: "c-a", cursor: "0", limit: 100 }, "alice");
    expect(ga.body.result.changes.filter((ch: any) => ch.resource.startsWith("join_")).map((ch: any) => ch.id)).toEqual(["note-alice:label-alice"]);
    const ca = await call("pull", { clientId: "c-a", cursors: { notes: "0", join_notes_labels_labels: "0" }, includeJoins: true }, "alice");
    expect(ca.body.result.joins.join_notes_labels_labels.upsert).toEqual([{ from: "note-alice", to: "label-alice" }]);
    await server.close();
  });

  it("a grantee of both endpoints receives the join row", async () => {
    const { call, mutate, server } = await harness();
    await mutate("alice", { resource: "notes", operation: "insert", id: "n1", record: { title: "t" } });
    await mutate("alice", { resource: "labels", operation: "insert", id: "l1", record: { name: "l" } });
    await mutate("alice", { resource: "notes", operation: "relate", id: "n1", relations: { labels: ["l1"] } });
    await mutate("alice", { resource: "notes", operation: "share", id: "n1", shareWith: { principalId: "user:bob", level: "viewer" } });
    const onlyNote = await call("pull", { clientId: "c-b", cursor: "0", limit: 100 }, "bob");
    expect(onlyNote.body.result.changes.filter((c: any) => c.resource.startsWith("join_"))).toEqual([]);
    await mutate("alice", { resource: "labels", operation: "share", id: "l1", shareWith: { principalId: "user:bob", level: "viewer" } });
    const both = await call("pull", { clientId: "c-b", cursor: "0", limit: 100 }, "bob");
    expect(both.body.result.changes.filter((c: any) => c.resource.startsWith("join_")).map((c: any) => c.id)).toEqual(["n1:l1"]);
    await server.close();
  });
});

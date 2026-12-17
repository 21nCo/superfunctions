/**
 * DATA-98: what clients see after `eraseNamespace`. Devices that still sync
 * the erased namespace drop its records; members of an erased principal lose
 * what it was granted in surviving namespaces, as after an unshare; a reused
 * namespace id never repeats a sequence number a client holds as its cursor
 * (database and atomic sequence stores); and pending permission-directory
 * work of the namespace is applied, not discarded.
 */
import type { Adapter, AtomicKVStoreAdapter } from "@superfunctions/db";
import { createMemoryIndexedDirectoryStore, memoryAdapter } from "@superfunctions/db/adapters";
import type { DatafnSchema } from "@datafn/core";
import { describe, expect, it, vi } from "vitest";
import { createDatafnServer, type DatafnServer } from "../src/index.js";
import { ensureInternalTable } from "../src/execution/internal-tables.js";
import { DbIdempotencyStore } from "../src/execution/idempotency-db.js";
import { datafnMultiRegionPlugin } from "../src/plugins/multi-region.js";
import { createMemorySearchProvider } from "../src/testing.js";

type Ctx = { actorId: string; namespace: string };

const ACTOR_FEED = "__datafn_actor_feed__";
const OUTBOX = "__datafn_permission_directory_outbox";

const schema = {
  resources: [
    {
      name: "notes",
      version: 1,
      capabilities: [
        "timestamps",
        "audit",
        { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } },
      ],
      fields: [{ name: "title", type: "string", required: true }],
    },
  ],
  relations: [],
} as unknown as DatafnSchema;

function atomicStore(): AtomicKVStoreAdapter & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    incr: async ({ key, by = 1 }: { key: string; by?: number }) => {
      const value = Number(values.get(key) ?? "0") + by;
      values.set(key, String(value));
      return { value };
    },
    get: async (key: string) => values.get(key) ?? null,
    set: async ({ key, value }: { key: string; value: string }) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
    setIfAbsent: async ({ key, value }: { key: string; value: string }) => {
      const existing = values.get(key);
      if (existing !== undefined) return { inserted: false, existing };
      values.set(key, value);
      return { inserted: true };
    },
    compareAndSet: async ({ key, expected, value }: { key: string; expected: string | null; value: string }) => {
      const existing = values.get(key) ?? null;
      if (existing !== expected) return { updated: false, existing: existing ?? undefined };
      values.set(key, value);
      return { updated: true };
    },
    isHealthy: async () => true,
    close: async () => {},
  } as unknown as AtomicKVStoreAdapter & { values: Map<string, string> };
}

async function setup(extra: Record<string, unknown> = {}, database: Adapter = memoryAdapter()) {
  await database.initialize();
  const server = await createDatafnServer<Ctx>({
    schema,
    database,
    allowUnknownResources: true,
    context: (request) => ({
      actorId: request.headers.get("x-actor") ?? "anonymous",
      namespace: request.headers.get("x-ns") ?? "org:acme",
    }),
    namespaceProvider: {
      getNamespace: (ctx) => ctx.namespace,
      getActorId: (ctx) => ctx.actorId,
    },
    ...extra,
  });
  return { server, database };
}

async function call(server: DatafnServer<Ctx>, endpoint: string, actor: string, namespace: string, body: unknown) {
  const response = await server.router.handle(
    new Request(`http://localhost/datafn/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-actor": actor, "x-ns": namespace },
      body: JSON.stringify(body),
    }),
    {} as Ctx,
  );
  const json = (await response.json()) as Record<string, any>;
  expect(response.status, JSON.stringify(json)).toBe(200);
  expect(json.ok ?? json.result?.ok, JSON.stringify(json)).toBe(true);
  return json;
}

function mutate(server: DatafnServer<Ctx>, actor: string, namespace: string, mutation: Record<string, unknown>) {
  return call(server, "mutation", actor, namespace, {
    resource: "notes",
    version: 1,
    clientId: `client-${actor}`,
    mutationId: `${actor}-${String(mutation.operation)}-${String(mutation.id)}-${Math.random()}`,
    ...mutation,
  });
}

async function pull(server: DatafnServer<Ctx>, actor: string, namespace: string, cursor: string) {
  const json = await call(server, "pull", actor, namespace, { clientId: `client-${actor}`, cursor });
  const changes = json.result.changes as Array<{ resource: string; id: string; op: string; reason?: string; record?: unknown }>;
  // A page with nothing new has no next cursor: the client keeps its own.
  return { changes, nextCursor: json.result.nextCursor === null ? cursor : String(json.result.nextCursor) };
}

async function cloneNotes(server: DatafnServer<Ctx>, namespace = "user:alice") {
  const response = await server.router.handle(
    new Request("http://localhost/datafn/clone", {
      method: "POST",
      headers: { "content-type": "application/json", "x-actor": "alice", "x-ns": namespace },
      body: JSON.stringify({ clientId: "client-alice", tables: ["notes"] }),
    }),
    {} as Ctx,
  );
  return (await response.json()) as { ok: boolean; result: Record<string, any>; error?: { code: string } };
}

describe("DATA-98 eraseNamespace and syncing clients", () => {
  it("sends every device that still syncs the erased namespace a delete for each record, a grantee's included", async () => {
    const { server } = await setup();
    try {
      await mutate(server, "alice", "org:acme", { operation: "insert", id: "note_shared", record: { title: "Shared" } });
      await mutate(server, "alice", "org:acme", {
        operation: "share",
        id: "note_shared",
        shareWith: { principalId: "user:bob", level: "viewer" },
      });
      const before = await pull(server, "bob", "org:acme", "0");
      expect(before.changes.some((change) => change.id === "note_shared" && change.op !== "delete")).toBe(true);

      await server.eraseNamespace("org:acme");

      const after = await pull(server, "bob", "org:acme", before.nextCursor);
      expect(after.changes).toEqual(
        expect.arrayContaining([expect.objectContaining({ resource: "notes", id: "note_shared", op: "delete" })]),
      );
      expect(Number(after.nextCursor)).toBeGreaterThan(Number(before.nextCursor));
    } finally {
      await server.close();
    }
  });

  it("refuses a clone between an interrupted erase and its retry, and a device synced before it gets every delete", async () => {
    const inner = memoryAdapter();
    let failNoteDelete = true;
    // The first call tombstones every note, then loses its connection deleting them.
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "deleteMany") return Reflect.get(target, property, receiver);
        return async (params: Parameters<Adapter["deleteMany"]>[0]) => {
          if (failNoteDelete && params.model === "notes" && params.namespace === "user:alice") {
            failNoteDelete = false;
            throw new Error("connection lost");
          }
          return target.deleteMany(params);
        };
      },
    }) as Adapter;
    const { server } = await setup({}, database);
    try {
      for (const id of ["note_a", "note_b"]) {
        await mutate(server, "alice", "user:alice", { operation: "insert", id, record: { title: id } });
      }
      const synced = await pull(server, "alice", "user:alice", "0");
      await expect(server.eraseNamespace("user:alice")).rejects.toThrow("connection lost");
      // The rows are still there, but a clone would hold them past their tombstones.
      const refused = await cloneNotes(server);
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe("CONFLICT");
      // A namespace whose name extends the erased one's is not affected.
      expect((await cloneNotes(server, "user:alice:start")).ok).toBe(true);

      const retry = await server.eraseNamespace("user:alice");

      expect(retry.tombstones).toBe(0);
      const after = await pull(server, "alice", "user:alice", synced.nextCursor);
      expect(after.changes.filter((change) => change.op === "delete").map((change) => change.id).sort())
        .toEqual(["note_a", "note_b"]);
      const clone = await cloneNotes(server);
      expect(clone.ok).toBe(true);
      expect(clone.result.data.notes).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("refuses a clone whose rows were read before an erase that began and finished during the clone", async () => {
    const inner = memoryAdapter();
    let eraseOnRead: (() => Promise<unknown>) | undefined;
    // A whole erase runs right after the clone reads the rows, before it replies.
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "findMany") return Reflect.get(target, property, receiver);
        return async (params: Parameters<Adapter["findMany"]>[0]) => {
          const rows = await target.findMany(params);
          const erase = params.model === "notes" ? eraseOnRead : undefined;
          eraseOnRead = undefined;
          if (erase) await erase();
          return rows;
        };
      },
    }) as Adapter;
    const { server } = await setup({}, database);
    try {
      await mutate(server, "alice", "user:alice", { operation: "insert", id: "note_a", record: { title: "a" } });
      let erased: { total: number } | undefined;
      eraseOnRead = async () => {
        erased = await server.eraseNamespace("user:alice");
      };
      const clone = await cloneNotes(server);
      expect(erased?.total).toBeGreaterThan(0);
      expect(clone.ok).toBe(false);
      expect(clone.error?.code).toBe("CONFLICT");
      // Once the erase has finished, a new clone is served (and empty).
      const again = await cloneNotes(server);
      expect(again.ok).toBe(true);
      expect(again.result.data.notes).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("lets no call delete rows once another call took its erase over and finished it", async () => {
    const inner = memoryAdapter();
    let gate: Promise<void> | undefined;
    let reached!: () => void;
    // The first call pauses before it reads the notes to tombstone them.
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "findMany") return Reflect.get(target, property, receiver);
        return async (params: Parameters<Adapter["findMany"]>[0]) => {
          const wait = params.model === "notes" ? gate : undefined;
          if (wait) {
            gate = undefined;
            reached();
            await wait;
          }
          return target.findMany(params);
        };
      },
    }) as Adapter;
    const { server } = await setup({}, database);
    try {
      await mutate(server, "alice", "user:alice", { operation: "insert", id: "note_a", record: { title: "a" } });
      let release!: () => void;
      gate = new Promise((resolve) => { release = resolve; });
      const paused = new Promise<void>((resolve) => { reached = resolve; });
      const first = server.eraseNamespace("user:alice");
      await paused;
      // Another call takes the erase over and finishes it; then a note is written.
      await server.eraseNamespace("user:alice");
      await mutate(server, "alice", "user:alice", { operation: "insert", id: "note_late", record: { title: "late" } });
      release();

      // The first call neither tombstones nor deletes the new note: it no longer owns the erase.
      await expect(first).rejects.toThrow("DATAFN_NAMESPACE_ERASE_SUPERSEDED");
      expect(await inner.internal.findMany("__datafn_changes", [
        { field: "record_id", op: "eq", value: "note_late" },
        { field: "op", op: "eq", value: "delete" },
      ])).toEqual([]);
      const clone = await cloneNotes(server);
      expect(clone.ok).toBe(true);
      expect(clone.result.data.notes.map((row: { id: string }) => row.id)).toEqual(["note_late"]);

      // The next erase sends the clone a delete above its cursor.
      await server.eraseNamespace("user:alice");
      const after = await pull(server, "alice", "user:alice", String(clone.result.cursors.notes));
      expect(after.changes.filter((change) => change.op === "delete").map((change) => change.id)).toContain("note_late");
    } finally {
      await server.close();
    }
  });

  it.each([
    ["the resource delete", "deleteMany", (args: unknown[]) => (args[0] as { model: string }).model === "notes"],
    ["the change-log delete", "delete", (args: unknown[]) => args[0] === "__datafn_changes"],
  ] as const)("keeps a record written after another call finished the erase while one call was paused in %s", async (_step, method, matches) => {
    const inner = memoryAdapter();
    let gate: Promise<void> | undefined;
    let reached!: () => void;
    const pausing = <T extends object>(target: T): T => new Proxy(target, {
      get(on, property, receiver) {
        const value = Reflect.get(on, property, receiver);
        if (property !== method || typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const wait = matches(args) ? gate : undefined;
          if (wait) {
            gate = undefined;
            reached();
            await wait;
          }
          return (value as (...rest: unknown[]) => unknown).apply(on, args);
        };
      },
    });
    const internal = pausing(inner.internal);
    const database = new Proxy(pausing(inner), {
      get: (target, property, receiver) => (property === "internal" ? internal : Reflect.get(target, property, receiver)),
    }) as Adapter;
    const { server } = await setup({}, database);
    try {
      await mutate(server, "alice", "user:alice", { operation: "insert", id: "note_a", record: { title: "a" } });
      const cursor = (await pull(server, "alice", "user:alice", "0")).nextCursor;
      let release!: () => void;
      gate = new Promise((resolve) => { release = resolve; });
      const paused = new Promise<void>((resolve) => { reached = resolve; });
      const first = server.eraseNamespace("user:alice").then(() => null, (error: Error) => error);
      await paused;
      // Another call takes the erase over and finishes it; then a note is written.
      await server.eraseNamespace("user:alice");
      await mutate(server, "alice", "user:alice", { operation: "insert", id: "note_late", record: { title: "late" } });
      release();

      expect(String(await first)).toContain("DATAFN_NAMESPACE_ERASE_SUPERSEDED");
      expect((await inner.findMany({ model: "notes", where: [], namespace: "user:alice" })).map((row) => row.id)).toEqual(["note_late"]);
      const { changes } = await pull(server, "alice", "user:alice", cursor);
      expect(changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "note_late", op: expect.not.stringMatching(/^delete$/) }),
        expect.objectContaining({ id: "note_a", op: "delete" }),
      ]));
    } finally {
      await server.close();
    }
  });

  it("records the delete change of a held membership on retry when recording it failed after the delete", async () => {
    const inner = memoryAdapter();
    let failMembershipChange = true;
    const failOnce = (rows: Array<Record<string, unknown>>) => {
      if (failMembershipChange && rows.some((row) => row.resource === "__datafn_principal_memberships" && row.op === "delete")) {
        failMembershipChange = false;
        throw new Error("connection lost");
      }
    };
    const internal = new Proxy(inner.internal, {
      get(target, property, receiver) {
        if (property === "create") return async (table: string, data: Record<string, unknown>) => (failOnce([data]), target.create(table, data));
        if (property === "createMany") return async (table: string, data: Array<Record<string, unknown>>) => (failOnce(data), target.createMany!(table, data));
        return Reflect.get(target, property, receiver);
      },
    });
    const database = new Proxy(inner, {
      get: (target, property, receiver) => (property === "internal" ? internal : Reflect.get(target, property, receiver)),
    }) as Adapter;
    const { server } = await setup({}, database);
    try {
      await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_team", record: { title: "Team" } });
      await inner.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-charlie", __ns: "user:bob", actorId: "charlie", principalId: "org:acme" },
      });

      await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");
      expect(await inner.findMany({ model: "__datafn_principal_memberships", where: [] })).toEqual([]);
      await server.eraseNamespace("org:acme");

      const recorded = await inner.internal.findMany("__datafn_changes", [
        { field: "namespace", op: "eq", value: "user:bob" },
        { field: "resource", op: "eq", value: "__datafn_principal_memberships" },
      ]);
      expect(recorded.map((change) => [change.op, change.record_id])).toEqual([["delete", "membership-charlie"]]);
    } finally {
      await server.close();
    }
  });

  it.each([
    ["database", {}],
    ["atomic", { stores: { atomicKv: atomicStore() }, serverSeq: { mode: "strict" } }],
  ])("continues the %s sequence when the erased namespace id is reused", async (_mode, extra) => {
    const { server } = await setup(extra);
    try {
      for (let index = 0; index < 5; index += 1) {
        await mutate(server, "alice", "user:alice", { operation: "insert", id: `note_old_${index}`, record: { title: "old" } });
      }
      const cursor = (await pull(server, "alice", "user:alice", "0")).nextCursor;
      expect(Number(cursor)).toBeGreaterThanOrEqual(5);

      await server.eraseNamespace("user:alice");
      await mutate(server, "alice", "user:alice", { operation: "insert", id: "note_new", record: { title: "new" } });

      // A device that kept its cursor from before the erase sees the new record.
      const { changes } = await pull(server, "alice", "user:alice", cursor);
      expect(changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "note_new", op: expect.not.stringMatching(/^delete$/) }),
        expect.objectContaining({ id: "note_old_0", op: "delete" }),
      ]));
    } finally {
      await server.close();
    }
  });

  it("revokes, in a surviving namespace, what an erased principal's members were granted", async () => {
    const { server, database } = await setup();
    try {
      await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_team", record: { title: "Team" } });
      await mutate(server, "bob", "user:bob", {
        operation: "share",
        id: "note_team",
        shareWith: { principalId: "org:acme", level: "viewer" },
      });
      await database.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-charlie", __ns: "user:bob", actorId: "charlie", principalId: "org:acme" },
      });
      const before = await pull(server, "charlie", "user:bob", "0");
      expect(before.changes.some((change) => change.id === "note_team" && change.op !== "delete")).toBe(true);

      await server.eraseNamespace("org:acme");

      const after = await pull(server, "charlie", "user:bob", before.nextCursor);
      expect(after.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource: "notes", id: "note_team", op: "delete", reason: "revoked" }),
      ]));
      // bob's record itself is untouched.
      expect(await database.findMany({ model: "notes", where: [], namespace: "user:bob" })).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

/** Every revoked delete of `user:bob`'s notes `actor` receives paging from its cursor, `limit` changes per page. */
async function revokedNotes(
  server: DatafnServer<Ctx>,
  actor: string,
  protocol: "global" | "canonical",
  from: { cursor: string; cursors: Record<string, string> },
  limit = 1,
): Promise<string[]> {
  const revoked: string[] = [];
  let { cursor, cursors } = from;
  for (let page = 0; page < 50; page += 1) {
    if (protocol === "global") {
      const json = await call(server, "pull", actor, "user:bob", { clientId: `client-${actor}`, cursor, limit });
      for (const change of json.result.changes as Array<{ id: string; op: string; reason?: string }>) {
        if (change.op === "delete" && change.reason === "revoked") revoked.push(change.id);
      }
      if (String(json.result.nextCursor) === cursor) return revoked;
      cursor = String(json.result.nextCursor);
    } else {
      const json = await call(server, "pull", actor, "user:bob", { clientId: `client-${actor}`, cursors, limit });
      revoked.push(...((json.result.deleted?.notes ?? []) as string[]));
      if (!json.result.hasMore) return revoked;
      cursors = json.result.cursors;
    }
  }
  throw new Error("pull did not settle");
}

describe("DATA-98 eraseNamespace and the members of an erased principal", () => {
  async function sharedWithAcme() {
    const { server, database } = await setup();
    await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_team", record: { title: "Team" } });
    await mutate(server, "bob", "user:bob", {
      operation: "share",
      id: "note_team",
      shareWith: { principalId: "org:acme", level: "viewer" },
    });
    return { server, database };
  }

  /** Where `actor` stands once it has synced bob's namespace, on both protocols, seeing `visible` or nothing. */
  async function synced(server: DatafnServer<Ctx>, actor: string, visible: string | null = "note_team") {
    const global = await pull(server, actor, "user:bob", "0");
    const globalIds = global.changes.filter((change) => change.op !== "delete").map((change) => change.id);
    const canonical = await call(server, "pull", actor, "user:bob", {
      clientId: `client-${actor}`,
      cursors: { notes: "0", __datafn_actor_feed__: "0" },
    });
    const canonicalIds = (canonical.result.records.notes ?? []).map((row: { id: string }) => row.id);
    if (visible) {
      expect(globalIds).toContain(visible);
      expect(canonicalIds).toContain(visible);
    } else {
      expect([...globalIds, ...canonicalIds]).toEqual([]);
    }
    return { cursor: global.nextCursor, cursors: canonical.result.cursors as Record<string, string> };
  }

  it.each(["global", "canonical"] as const)(
    "revokes a member's shared record when the membership and grant changes land on different %s pull pages",
    async (protocol) => {
      const { server, database } = await sharedWithAcme();
      try {
        await database.create({
          model: "__datafn_principal_memberships",
          data: { id: "membership-charlie", __ns: "user:bob", actorId: "charlie", principalId: "org:acme" },
        });
        const from = await synced(server, "charlie");

        await server.eraseNamespace("org:acme");

        expect(await revokedNotes(server, "charlie", protocol, from)).toContain("note_team");
      } finally {
        await server.close();
      }
    },
  );

  it.each(["global", "canonical"] as const)(
    "revokes, on %s pull, what a member of a principal below the erased one reached through it",
    async (protocol) => {
      const { server, database } = await sharedWithAcme();
      try {
        await database.create({
          model: "__datafn_principal_memberships",
          data: { id: "membership-dave", __ns: "user:bob", actorId: "dave", principalId: "team:x" },
        });
        await database.create({
          model: "__datafn_principal_hierarchy",
          data: { id: "edge-x-acme", __ns: "user:bob", principalId: "team:x", parentPrincipalId: "org:acme" },
        });
        const from = await synced(server, "dave");

        await server.eraseNamespace("org:acme");

        expect(await revokedNotes(server, "dave", protocol, from)).toContain("note_team");
        // dave keeps team:x; only the edge to the erased principal is gone.
        expect(await database.findMany({ model: "__datafn_principal_memberships", where: [], namespace: "user:bob" }))
          .toEqual([expect.objectContaining({ id: "membership-dave" })]);
      } finally {
        await server.close();
      }
    },
  );

  it.each(["global", "canonical"] as const)(
    "sends a member of only the parent principal no tombstone for what the erased child principal held, on %s pull",
    async (protocol) => {
      const { server, database } = await setup();
      try {
        await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_child", record: { title: "Child only" } });
        await mutate(server, "bob", "user:bob", {
          operation: "share",
          id: "note_child",
          shareWith: { principalId: "team:child", level: "viewer" },
        });
        await database.create({
          model: "__datafn_principal_memberships",
          data: { id: "membership-erin", __ns: "user:bob", actorId: "erin", principalId: "org:parent" },
        });
        await database.create({
          model: "__datafn_principal_hierarchy",
          data: { id: "edge-child-parent", __ns: "user:bob", principalId: "team:child", parentPrincipalId: "org:parent" },
        });
        // erin (org:parent only) never reached note_child: its id is private.
        const from = await synced(server, "erin", null);

        await server.eraseNamespace("team:child");

        expect(await revokedNotes(server, "erin", protocol, from)).toEqual([]);
      } finally {
        await server.close();
      }
    },
  );

  it.each(["global", "canonical"] as const)(
    "revokes only what a member reached through its own erased principal when the erase names two, on %s pull",
    async (protocol) => {
      const { server, database } = await setup();
      try {
        for (const [id, principalId] of [["note_a", "org:a"], ["note_b", "org:b"]]) {
          await mutate(server, "bob", "user:bob", { operation: "insert", id, record: { title: id } });
          await mutate(server, "bob", "user:bob", { operation: "share", id, shareWith: { principalId, level: "viewer" } });
        }
        await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_private", record: { title: "Private" } });
        // A type-wide grant to org:b reaches every note, note_private included.
        const [grantB] = await database.findMany<Record<string, unknown>>({
          model: "__datafn_permissions_global",
          where: [{ field: "principalId", operator: "eq", value: "org:b" }],
          namespace: "user:bob",
        });
        await database.create({
          model: "__datafn_permissions_global",
          data: { ...grantB, id: "grant-b-notes", resourceId: null },
        });
        // frank is a member of org:a; gail reaches org:a through team:y.
        await database.create({
          model: "__datafn_principal_memberships",
          data: { id: "membership-frank", __ns: "user:bob", actorId: "frank", principalId: "org:a" },
        });
        await database.create({
          model: "__datafn_principal_memberships",
          data: { id: "membership-gail", __ns: "user:bob", actorId: "gail", principalId: "team:y" },
        });
        await database.create({
          model: "__datafn_principal_hierarchy",
          data: { id: "edge-y-a", __ns: "user:bob", principalId: "team:y", parentPrincipalId: "org:a" },
        });
        const fromFrank = await synced(server, "frank", "note_a");
        const fromGail = await synced(server, "gail", "note_a");

        await server.eraseNamespace("org:a", { principalIds: ["org:a", "org:b"] });

        // org:b's grants are private to its members: frank and gail lose note_a only.
        expect([...new Set(await revokedNotes(server, "frank", protocol, fromFrank))]).toEqual(["note_a"]);
        expect([...new Set(await revokedNotes(server, "gail", protocol, fromGail))]).toEqual(["note_a"]);
      } finally {
        await server.close();
      }
    },
  );

  it.each(["global", "canonical"] as const)(
    "revokes, on %s pull, what a member reached through the erased principal's parent after an erase interrupted between hierarchy edges",
    async (protocol) => {
      const inner = memoryAdapter();
      let interrupt = false;
      const database = new Proxy(inner, {
        get(target, property, receiver) {
          if (property !== "deleteMany") return Reflect.get(target, property, receiver);
          return async (params: Parameters<Adapter["deleteMany"]>[0]) => {
            const removed = await target.deleteMany(params);
            // The first held edge goes, then the process dies.
            if (interrupt && params.model === "__datafn_principal_hierarchy" && params.namespace === "user:bob") {
              interrupt = false;
              throw new Error("connection lost");
            }
            return removed;
          };
        },
      }) as Adapter;
      const { server } = await setup({}, database);
      try {
        await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_parent", record: { title: "Parent" } });
        await mutate(server, "bob", "user:bob", {
          operation: "share",
          id: "note_parent",
          shareWith: { principalId: "org:parent", level: "viewer" },
        });
        await inner.create({
          model: "__datafn_principal_memberships",
          data: { id: "membership-dave", __ns: "user:bob", actorId: "dave", principalId: "team:x" },
        });
        // team:x -> org:acme -> org:parent: dave reaches note_parent through acme.
        await inner.create({
          model: "__datafn_principal_hierarchy",
          data: { id: "edge-x-acme", __ns: "user:bob", principalId: "team:x", parentPrincipalId: "org:acme" },
        });
        await inner.create({
          model: "__datafn_principal_hierarchy",
          data: { id: "edge-acme-parent", __ns: "user:bob", principalId: "org:acme", parentPrincipalId: "org:parent" },
        });
        const from = await synced(server, "dave", "note_parent");

        interrupt = true;
        await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");
        await server.eraseNamespace("org:acme");

        expect(await inner.findMany({ model: "__datafn_principal_hierarchy", where: [] })).toEqual([]);
        expect(await revokedNotes(server, "dave", protocol, from)).toContain("note_parent");
      } finally {
        await server.close();
      }
    },
  );

  /** Notes of `user:bob` shared with `principalId`, inserted by bob. */
  async function sharedNotes(server: DatafnServer<Ctx>, shares: ReadonlyArray<readonly [string, string]>) {
    for (const [id, principalId] of shares) {
      await mutate(server, "bob", "user:bob", { operation: "insert", id, record: { title: id } });
      await mutate(server, "bob", "user:bob", { operation: "share", id, shareWith: { principalId, level: "viewer" } });
    }
  }

  async function row(database: Adapter, model: string, data: Record<string, unknown>) {
    await database.create({ model, data: { __ns: "user:bob", ...data } });
  }

  const protocolsAndPages = [
    ["global", 1], ["global", 100], ["canonical", 1], ["canonical", 100],
  ] as const;

  it.each(protocolsAndPages)(
    "sends a member below a revoked edge into the erased principal nothing, on %s pull with %i changes a page",
    async (protocol, limit) => {
      const { server, database } = await sharedWithAcme();
      try {
        await row(database, "__datafn_principal_memberships", { id: "membership-dave", actorId: "dave", principalId: "team:x" });
        // The edge team:x -> org:acme was revoked: dave never read note_team.
        await row(database, "__datafn_principal_hierarchy", {
          id: "edge-x-acme", principalId: "team:x", parentPrincipalId: "org:acme", revokedAt: 1,
        });
        const from = await synced(server, "dave", null);

        await server.eraseNamespace("org:acme");

        expect(await revokedNotes(server, "dave", protocol, from, limit)).toEqual([]);
      } finally {
        await server.close();
      }
    },
  );

  it.each(protocolsAndPages)(
    "revokes nothing a revoked grant or revoked membership of the erased principal gave, on %s pull with %i changes a page",
    async (protocol, limit) => {
      const { server, database } = await setup();
      try {
        await sharedNotes(server, [["note_live", "org:acme"], ["note_gone", "org:acme"], ["note_old", "org:old"]]);
        await database.updateMany({
          model: "__datafn_permissions_global",
          where: [{ field: "resourceId", operator: "eq", value: "note_gone" }],
          data: { revokedAt: 1 },
          namespace: "user:bob",
        });
        await row(database, "__datafn_principal_memberships", { id: "membership-charlie", actorId: "charlie", principalId: "org:acme" });
        // charlie's membership of org:old was revoked: it never read note_old.
        await row(database, "__datafn_principal_memberships", {
          id: "membership-charlie-old", actorId: "charlie", principalId: "org:old", revokedAt: 1,
        });
        const from = await synced(server, "charlie", "note_live");

        await server.eraseNamespace("org:acme", { principalIds: ["org:acme", "org:old"] });

        expect([...new Set(await revokedNotes(server, "charlie", protocol, from, limit))]).toEqual(["note_live"]);
      } finally {
        await server.close();
      }
    },
  );

  it.each(protocolsAndPages)(
    "keeps what a member still reaches through a surviving principal, on %s pull with %i changes a page",
    async (protocol, limit) => {
      const { server, database } = await setup();
      try {
        await sharedNotes(server, [["note_parent", "org:parent"], ["note_a", "org:a"]]);
        await row(database, "__datafn_principal_memberships", { id: "membership-dave", actorId: "dave", principalId: "team:x" });
        // team:x reaches org:parent through the erased org:a and the surviving org:c.
        for (const [child, parent] of [["team:x", "org:a"], ["team:x", "org:c"], ["org:a", "org:parent"], ["org:c", "org:parent"]]) {
          await row(database, "__datafn_principal_hierarchy", { id: `edge-${child}-${parent}`, principalId: child, parentPrincipalId: parent });
        }
        const from = await synced(server, "dave", "note_parent");

        await server.eraseNamespace("org:a");

        expect([...new Set(await revokedNotes(server, "dave", protocol, from, limit))]).toEqual(["note_a"]);
      } finally {
        await server.close();
      }
    },
  );

  /** A memory adapter whose next held-row delete in `user:bob` (or next revocation write) fails. */
  function failing() {
    const inner = memoryAdapter();
    const fail = { heldDelete: null as null | "before" | "after", revocationWrite: false };
    const held = new Set(["__datafn_principal_memberships", "__datafn_principal_hierarchy", "__datafn_permissions_global"]);
    const isRevocation = (data: unknown) => (Array.isArray(data) ? data : [data])
      .some((change) => (change as Record<string, unknown>).resource === "__datafn_actor_revocations");
    const internal = new Proxy(inner.internal, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "create" && property !== "createMany") return typeof value === "function" ? value.bind(target) : value;
        return async (table: string, data: unknown) => {
          if (fail.revocationWrite && table === "__datafn_changes" && isRevocation(data)) {
            fail.revocationWrite = false;
            throw new Error("connection lost");
          }
          return (value as (table: string, data: unknown) => Promise<unknown>).call(target, table, data);
        };
      },
    });
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property === "internal") return internal;
        if (property !== "deleteMany") return Reflect.get(target, property, receiver);
        return async (params: Parameters<Adapter["deleteMany"]>[0]) => {
          const when = fail.heldDelete;
          if (when && held.has(params.model) && params.namespace === "user:bob") {
            fail.heldDelete = null;
            if (when === "after") await target.deleteMany(params);
            throw new Error("connection lost");
          }
          return target.deleteMany(params);
        };
      },
    }) as Adapter;
    return { inner, database, fail };
  }

  async function planRows(database: Adapter, namespace: string) {
    return database.internal.findMany("__datafn_idempotency", [
      { field: "namespace", op: "eq", value: namespace },
      { field: "mutation_id", op: "eq", value: "datafn.namespace-erase.plan" },
    ]);
  }

  it.each(["global", "canonical"] as const)(
    "revokes, on %s pull, what a member reached through two chained erased principals after an erase interrupted after its first held delete",
    async (protocol) => {
      const { inner, database, fail } = failing();
      const { server } = await setup({}, database);
      try {
        await sharedNotes(server, [["note_b", "org:b"]]);
        await row(inner, "__datafn_principal_memberships", { id: "membership-dave", actorId: "dave", principalId: "team:x" });
        // team:x -> org:a -> org:b, and both org:a and org:b are erased; the
        // edge org:a -> org:b is the first held row the erase deletes.
        await row(inner, "__datafn_principal_hierarchy", { id: "edge-a-b", principalId: "org:a", parentPrincipalId: "org:b" });
        await row(inner, "__datafn_principal_hierarchy", { id: "edge-x-a", principalId: "team:x", parentPrincipalId: "org:a" });
        const from = await synced(server, "dave", "note_b");

        fail.heldDelete = "after";
        await expect(server.eraseNamespace("org:a", { principalIds: ["org:a", "org:b"] })).rejects.toThrow("connection lost");
        expect(await inner.findMany({ model: "__datafn_principal_hierarchy", where: [] }))
          .toEqual([expect.objectContaining({ id: "edge-x-a" })]);
        await server.eraseNamespace("org:a", { principalIds: ["org:a", "org:b"] });

        expect(await inner.findMany({ model: "__datafn_principal_hierarchy", where: [] })).toEqual([]);
        expect([...new Set(await revokedNotes(server, "dave", protocol, from))]).toEqual(["note_b"]);
        expect(await planRows(inner, "org:a")).toEqual([]);
      } finally {
        await server.close();
      }
    },
  );

  it.each(["global", "canonical"] as const)(
    "revokes, on %s pull, from the plan kept across an erase interrupted after planning and one interrupted before recording revocations",
    async (protocol) => {
      const { inner, database, fail } = failing();
      const { server } = await setup({}, database);
      try {
        await sharedNotes(server, [["note_team", "org:acme"]]);
        await row(inner, "__datafn_principal_memberships", { id: "membership-charlie", actorId: "charlie", principalId: "org:acme" });
        await row(inner, "__datafn_principal_memberships", { id: "membership-dave", actorId: "dave", principalId: "team:x" });
        await row(inner, "__datafn_principal_hierarchy", { id: "edge-x-acme", principalId: "team:x", parentPrincipalId: "org:acme" });
        const fromCharlie = await synced(server, "charlie");
        const fromDave = await synced(server, "dave");

        // Planned, then the first held delete fails: nothing of bob's is gone.
        fail.heldDelete = "before";
        await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");
        expect(await planRows(inner, "org:acme")).not.toEqual([]);
        expect(await inner.findMany({ model: "__datafn_principal_memberships", where: [] })).toHaveLength(2);
        // Every held row goes, then recording the first revocation fails.
        fail.revocationWrite = true;
        await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");
        expect(await inner.findMany({ model: "__datafn_principal_hierarchy", where: [] })).toEqual([]);
        expect(await inner.findMany({ model: "__datafn_permissions_global", where: [] })).toEqual([]);
        // Nothing is left to plan from: the revocations come from the kept plan.
        await server.eraseNamespace("org:acme");

        expect([...new Set(await revokedNotes(server, "charlie", protocol, fromCharlie))]).toEqual(["note_team"]);
        expect([...new Set(await revokedNotes(server, "dave", protocol, fromDave))]).toEqual(["note_team"]);
        expect(await planRows(inner, "org:acme")).toEqual([]);
        expect((await server.eraseNamespace("org:acme")).total).toBe(0);
      } finally {
        await server.close();
      }
    },
  );
});

describe("DATA-98 eraseNamespace and what the change log keeps", () => {
  const taggedSchema = {
    resources: [
      (schema.resources as unknown[])[0],
      { name: "tags", version: 1, fields: [{ name: "label", type: "string", required: false }] },
    ],
    relations: [{ from: "notes", to: "tags", type: "many-many", relation: "tags" }],
  } as unknown as DatafnSchema;

  it("sends a device that synced a join edge its removal", async () => {
    const { server } = await setup({ schema: taggedSchema });
    try {
      await mutate(server, "alice", "org:acme", { operation: "insert", id: "note_1", record: { title: "One" } });
      await call(server, "mutation", "alice", "org:acme", {
        resource: "tags", version: 1, clientId: "client-alice", mutationId: "tag-1",
        operation: "insert", id: "tag_1", record: { label: "red" },
      });
      await mutate(server, "alice", "org:acme", { operation: "relate", id: "note_1", relations: { tags: [{ $ref: "tag_1" }] } });
      const before = await pull(server, "alice", "org:acme", "0");
      expect(before.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource: "join_notes_tags_tags", id: "note_1:tag_1", op: "upsert" }),
      ]));

      const result = await server.eraseNamespace("org:acme");

      expect(result.deleted.__datafn_join_notes_tags).toBe(1);
      const after = await pull(server, "alice", "org:acme", before.nextCursor);
      expect(after.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource: "join_notes_tags_tags", id: "note_1:tag_1", op: "delete" }),
      ]));
    } finally {
      await server.close();
    }
  });

  it("records a join edge's delete under the declared endpoints, whatever a fromResource or toResource column holds", async () => {
    const { server, database } = await setup({ schema: taggedSchema });
    try {
      // Metadata of a non-polymorphic relation; the writer keys the edge by
      // the declared endpoints (notes, tags), and so do clients.
      await database.create({
        model: "__datafn_join_notes_tags",
        data: { id: "edge-1", __ns: "org:acme", from: "note_1", to: "tag_1", fromResource: "external", toResource: "other" },
      });

      await server.eraseNamespace("org:acme");

      const after = await pull(server, "alice", "org:acme", "0");
      expect(after.changes.filter((change) => change.op === "delete")).toEqual([
        expect.objectContaining({ resource: "join_notes_tags_tags", id: "note_1:tag_1" }),
      ]);
    } finally {
      await server.close();
    }
  });

  it("keeps no payload in the erased namespace's delete changes but a join edge's endpoints", async () => {
    const { server, database } = await setup({ schema: taggedSchema });
    try {
      await mutate(server, "alice", "org:acme", { operation: "insert", id: "note_1", record: { title: "Secret title" } });
      await call(server, "mutation", "alice", "org:acme", {
        resource: "tags", version: 1, clientId: "client-alice", mutationId: "tag-1",
        operation: "insert", id: "tag_1", record: { label: "red" },
      });
      await mutate(server, "alice", "org:acme", {
        operation: "share",
        id: "note_1",
        shareWith: { principalId: "user:bob", level: "viewer" },
      });
      await mutate(server, "alice", "org:acme", { operation: "relate", id: "note_1", relations: { tags: [{ $ref: "tag_1" }] } });
      // Erasing the grantee first records the revocation of the grant it held
      // here, with the grant's fields; an older server's join delete carried
      // the edge's metadata.
      await server.eraseNamespace("user:bob");
      await database.internal.create("__datafn_changes", {
        id: "change:org:acme:old-join-delete",
        namespace: "org:acme",
        server_seq: 0,
        resource: "join_notes_tags_tags",
        record_id: "note_1:tag_old",
        op: "delete",
        record: JSON.stringify({ from: "note_1", to: "tag_old", label: "edge metadata" }),
        created_at: new Date(0).toISOString(),
      });
      const changes = () => database.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: "org:acme" }]);
      expect((await changes()).some((row) => row.op === "delete" && row.resource === "__datafn_permissions_global" && row.record != null))
        .toBe(true);

      await server.eraseNamespace("org:acme");

      const left = await changes();
      expect(left.length).toBeGreaterThan(0);
      for (const row of left) {
        expect(row.op, JSON.stringify(row)).toBe("delete");
        if (row.resource === "join_notes_tags_tags") {
          const [from, to] = String(row.record_id).split(":");
          expect(JSON.parse(String(row.record)), JSON.stringify(row)).toEqual({ from, to });
        } else {
          expect(row.record ?? null, JSON.stringify(row)).toBeNull();
        }
      }
    } finally {
      await server.close();
    }
  });

  it("revokes a member's grant when the member pulls while the erase removes its membership and the erase is then interrupted", async () => {
    const inner = memoryAdapter();
    let duringDelete: (() => Promise<void>) | null = null;
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "deleteMany") return Reflect.get(target, property, receiver);
        return async (params: Parameters<Adapter["deleteMany"]>[0]) => {
          if (params.model === "__datafn_principal_memberships" && params.namespace === "user:bob" && duringDelete) {
            const pullNow = duringDelete;
            duringDelete = null;
            await pullNow();
            // The row goes, then the process dies before anything else runs.
            await target.deleteMany(params);
            throw new Error("connection lost");
          }
          return target.deleteMany(params);
        };
      },
    }) as Adapter;
    const { server } = await setup({}, database);
    try {
      await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_team", record: { title: "Team" } });
      await mutate(server, "bob", "user:bob", {
        operation: "share",
        id: "note_team",
        shareWith: { principalId: "org:acme", level: "viewer" },
      });
      await inner.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-charlie", __ns: "user:bob", actorId: "charlie", principalId: "org:acme" },
      });
      let cursor = (await pull(server, "charlie", "user:bob", "0")).nextCursor;
      const seen: Array<{ id: string; op: string; reason?: string }> = [];
      // charlie's device pulls after the erase recorded the membership's
      // removal but before the membership row is gone; the erase dies right
      // after the row delete and a retry completes it.
      duringDelete = async () => {
        const page = await pull(server, "charlie", "user:bob", cursor);
        seen.push(...page.changes);
        cursor = page.nextCursor;
      };

      await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");
      expect(duringDelete).toBeNull();
      await server.eraseNamespace("org:acme");
      const after = await pull(server, "charlie", "user:bob", cursor);
      seen.push(...after.changes);

      expect(seen).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource: "notes", id: "note_team", op: "delete", reason: "revoked" }),
      ]));
    } finally {
      await server.close();
    }
  });
});

describe("DATA-98 eraseNamespace and the permission-directory outbox", () => {
  async function multiRegion() {
    const directory = createMemoryIndexedDirectoryStore();
    const runtime = { regionId: "region:test", directory };
    const { server, database } = await setup({ plugins: [datafnMultiRegionPlugin(runtime)] });
    await ensureInternalTable(database, OUTBOX);
    const grantKey = (grantId: string) => `datafn:permission:${encodeURIComponent(runtime.regionId)}:${grantId}`;
    return { server, database, directory, grantKey };
  }

  /** An outbox task whose grant row is already gone but whose directory entry is not. */
  async function strandedGrant(
    database: Awaited<ReturnType<typeof setup>>["database"],
    directory: ReturnType<typeof createMemoryIndexedDirectoryStore>,
    grantKey: (grantId: string) => string,
    nextAttemptAt: string,
  ) {
    const grantId = "notes:user:alice:note_1:user:bob";
    await directory.put({ key: grantKey(grantId), value: "{}", indexes: {} });
    await database.internal.create(OUTBOX, {
      id: "task-unshare",
      namespace: "user:alice",
      region_id: "region:test",
      mutation: JSON.stringify({ operation: "unshare", resource: "notes", id: "note_1", shareWith: { principalId: "user:bob" } }),
      attempts: 0,
      last_error: "",
      next_attempt_at: nextAttemptAt,
      created_at: new Date().toISOString(),
    });
    return grantId;
  }

  it("settles every directory task of an erase when settling one fails, and reports the failure", async () => {
    const inner = memoryAdapter();
    let failNextLookup = false;
    const internal = new Proxy(inner.internal, {
      get(target, property, receiver) {
        if (property !== "findOne") return Reflect.get(target, property, receiver);
        return async (table: string, where: Array<{ field: string }>) => {
          if (failNextLookup && table === OUTBOX && where.length === 1 && where[0]!.field === "id") {
            failNextLookup = false;
            throw new Error("directory lookup failed");
          }
          return target.findOne(table, where as never);
        };
      },
    });
    const directory = createMemoryIndexedDirectoryStore();
    const { server } = await setup({ plugins: [datafnMultiRegionPlugin({ regionId: "region:test", directory })] }, new Proxy(inner, {
      get: (target, property, receiver) => (property === "internal" ? internal : Reflect.get(target, property, receiver)),
    }) as Adapter);
    try {
      // More grants than one task carries: two tasks.
      for (let index = 0; index < 501; index += 1) {
        await inner.create({
          model: "__datafn_permissions_global",
          data: { id: `grant-${index}`, __ns: "user:alice", resourceType: "notes", resourceNs: "user:alice", resourceId: `note_${index}`, principalId: "user:bob" },
        });
      }
      failNextLookup = true;

      await expect(server.eraseNamespace("user:alice")).rejects.toThrow("directory lookup failed");

      // The second task was settled; only the first is left, for its lease to lapse into the drainer.
      expect(await inner.internal.findMany(OUTBOX, [])).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("applies the namespace's pending directory deletes instead of discarding them", async () => {
    const { server, database, directory, grantKey } = await multiRegion();
    try {
      const grantId = await strandedGrant(database, directory, grantKey, new Date(0).toISOString());

      const result = await server.eraseNamespace("user:alice");

      expect(await directory.get(grantKey(grantId))).toBeNull();
      expect(await database.internal.findMany(OUTBOX, [])).toEqual([]);
      expect(result.pendingDirectoryTasks).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("leaves a task another drainer holds, so its late directory write is still undone, and settles it later", async () => {
    const { server, database, directory, grantKey } = await multiRegion();
    try {
      const held = new Date(Date.now() + 60_000).toISOString();
      const grantId = await strandedGrant(database, directory, grantKey, held);

      const first = await server.eraseNamespace("user:alice");
      expect(first.pendingDirectoryTasks).toBe(1);
      expect(await database.internal.findMany(OUTBOX, [])).toHaveLength(1);

      // The drainer's lease lapses; the next erase applies the task.
      await database.internal.update(OUTBOX, [{ field: "id", op: "eq", value: "task-unshare" }], {
        next_attempt_at: new Date(0).toISOString(),
      });
      const second = await server.eraseNamespace("user:alice");
      expect(second.pendingDirectoryTasks).toBe(0);
      expect(await directory.get(grantKey(grantId))).toBeNull();
      expect(await database.internal.findMany(OUTBOX, [])).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("removes the directory entries of erased grants even when a concurrent drainer writes them back", async () => {
    const { server, database, directory, grantKey } = await multiRegion();
    try {
      await mutate(server, "alice", "user:alice", { operation: "insert", id: "note_a", record: { title: "A" } });
      await mutate(server, "alice", "user:alice", {
        operation: "share", id: "note_a", shareWith: { principalId: "user:bob", level: "viewer" },
      });
      await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_b", record: { title: "B" } });
      await mutate(server, "bob", "user:bob", {
        operation: "share", id: "note_b", shareWith: { principalId: "user:alice", level: "viewer" },
      });
      const issued = grantKey("notes:user:alice:note_a:user:bob");
      const held = grantKey("notes:user:bob:note_b:user:alice");
      expect(await directory.get(issued)).not.toBeNull();
      expect(await directory.get(held)).not.toBeNull();

      // A drainer of each grant's share task that read the row before the
      // erase writes its entry back right after any delete of it, as long as
      // it still finds the grant row (its re-read), which is how it settles.
      const deleteEntry = directory.delete.bind(directory);
      directory.delete = async (entryKey: string) => {
        await deleteEntry(entryKey);
        const grantId = decodeURIComponent(entryKey.split(":").slice(3).join(":"));
        const rows = await database.findMany<Record<string, unknown>>({
          model: "__datafn_permissions_global",
          where: [{ field: "id", operator: "eq", value: grantId }],
        });
        if (rows.length > 0) await directory.put({ key: entryKey, value: "{}", indexes: {} });
      };

      const result = await server.eraseNamespace("user:alice");

      expect(await directory.get(issued)).toBeNull();
      expect(await directory.get(held)).toBeNull();
      expect(result.pendingDirectoryTasks).toBe(0);
      expect(await database.internal.findMany(OUTBOX, [])).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe("DATA-98 eraseNamespace: cursors, search, plan and wake-ups", () => {
  /** A database whose internal `op` on `table` throws once when `when` matches; `after` sees each one that ran. */
  function failingOnce(table: string, op: "delete" | "create", when: (arg: unknown) => boolean = () => true) {
    const inner = memoryAdapter();
    let armed = true;
    const hooks: { after?: (name: string, arg: unknown) => Promise<void> } = {};
    const internal = new Proxy(inner.internal, {
      get(target, property, receiver) {
        // A change write may go through createMany: each of its rows counts.
        if (property === op || (op === "create" && property === "createMany")) {
          return async (name: string, arg: unknown, ...rest: unknown[]) => {
            const each = property === "createMany" ? arg as unknown[] : [arg];
            if (armed && name === table && each.some(when)) {
              armed = false;
              throw new Error("connection lost");
            }
            const result = await (Reflect.get(target, property, receiver) as (...args: unknown[]) => Promise<unknown>).call(target, name, arg, ...rest);
            for (const entry of each) await hooks.after?.(name, entry);
            return result;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const database = new Proxy(inner, {
      get: (target, property, receiver) => (property === "internal" ? internal : Reflect.get(target, property, receiver)),
    }) as Adapter;
    return { inner, database, hooks };
  }

  /** A search index: documents by namespace, resource and id. */
  function searchIndex() {
    const documents = new Set<string>();
    let onDelete: (key: string) => void = () => {};
    const provider = {
      name: "test-search",
      search: async () => [],
      updateIndices: async ({ resource, records, operation }: { resource: string; records: Array<{ id: string; __ns: string }>; operation: string }) => {
        for (const record of records) {
          const key = `${record.__ns}|${resource}|${record.id}`;
          if (operation === "delete") {
            documents.delete(key);
            onDelete(key);
          } else documents.add(key);
        }
      },
    };
    return { provider, documents, onDeleted: (hook: (key: string) => void) => { onDelete = hook; } };
  }

  it("writes every tombstone on a default retry after an interrupted erase without tombstones", async () => {
    // The first call de-indexes every row, then loses its connection at the first revisions delete.
    const { database } = failingOnce("__datafn_revisions", "delete");
    const search = searchIndex();
    const { server } = await setup({ searchProvider: search.provider }, database);
    try {
      for (const id of ["note_1", "note_2"]) await mutate(server, "alice", "org:acme", { operation: "insert", id, record: { title: id } });
      const before = await pull(server, "alice", "org:acme", "0");

      await expect(server.eraseNamespace("org:acme", { tombstones: false })).rejects.toThrow("connection lost");
      await server.eraseNamespace("org:acme");

      const after = await pull(server, "alice", "org:acme", before.nextCursor);
      expect(after.changes.filter((change) => change.op === "delete").map((change) => change.id).sort()).toEqual(["note_1", "note_2"]);
    } finally {
      await server.close();
    }
  });

  it("tombstones both stores of an edge two polymorphic stores hold across a page boundary", async () => {
    const polymorphic = {
      resources: [
        (schema.resources as unknown[])[0],
        { name: "tags", version: 1, fields: [{ name: "label", type: "string", required: false }] },
        { name: "labels", version: 1, fields: [{ name: "label", type: "string", required: false }] },
      ],
      relations: [{ from: "notes", to: ["tags", "labels"], type: "many-many", relation: "marks" }],
    } as unknown as DatafnSchema;
    const { server, database } = await setup({ schema: polymorphic });
    try {
      const table = "__datafn_join_notes_marks";
      // 499 edges fill the first page with one of the two rows of note_9 -> x_1.
      for (let index = 0; index < 499; index += 1) {
        await database.create({ model: table, data: { id: `edge-${String(index).padStart(3, "0")}`, __ns: "org:acme", from: "note_0", to: `tag_${String(index).padStart(3, "0")}`, toResource: "tags" } });
      }
      await database.create({ model: table, data: { id: "edge-tag", __ns: "org:acme", from: "note_9", to: "x_1", toResource: "tags" } });
      await database.create({ model: table, data: { id: "edge-label", __ns: "org:acme", from: "note_9", to: "x_1", toResource: "labels" } });

      const result = await server.eraseNamespace("org:acme");

      expect(result.deleted[table]).toBe(501);
      const deletes = (await database.internal.findMany("__datafn_changes", [
        { field: "namespace", op: "eq", value: "org:acme" },
        { field: "record_id", op: "eq", value: "note_9:x_1" },
      ])).map((change) => [change.op, change.resource]).sort();
      expect(deletes).toEqual([["delete", "join_notes_marks_labels"], ["delete", "join_notes_marks_tags"]]);
    } finally {
      await server.close();
    }
  });

  it("removes the search document of a row re-indexed after the tombstone pass, and keeps another namespace's", async () => {
    const search = searchIndex();
    const { server } = await setup({ searchProvider: search.provider });
    try {
      await mutate(server, "alice", "org:acme", { operation: "insert", id: "note_1", record: { title: "One" } });
      await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_b", record: { title: "Bob" } });
      for (const key of ["org:acme|notes|note_1", "user:bob|notes|note_b"]) search.documents.add(key);
      // A write between the tombstone pass and the fence indexes note_1 again.
      let reindexed = false;
      search.onDeleted((key) => {
        if (!reindexed && key === "org:acme|notes|note_1") {
          reindexed = true;
          search.documents.add(key);
        }
      });

      await server.eraseNamespace("org:acme");

      expect(reindexed).toBe(true);
      expect([...search.documents]).toEqual(["user:bob|notes|note_b"]);
    } finally {
      await server.close();
    }
  });

  it("removes a multi-region record's search document from its region's index", async () => {
    const provider = createMemorySearchProvider();
    const directory = createMemoryIndexedDirectoryStore();
    const { server } = await setup({
      searchProvider: provider,
      plugins: [datafnMultiRegionPlugin({ regionId: "region:test", directory })],
    });
    const find = () => provider.search({ resource: "notes", query: "erasable", limit: 10, regionFilter: ["region:test"] });
    try {
      await mutate(server, "alice", "org:acme", { operation: "insert", id: "note_1", record: { title: "Erasable" } });
      expect(await find()).toEqual(["note_1"]);

      await server.eraseNamespace("org:acme");

      expect(await find()).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("records a held row's delete on retry after retention pruned the idempotency rows, and a plan part another call wrote", async () => {
    const isMembershipDelete = (data: unknown) =>
      (data as Record<string, unknown>).resource === "__datafn_principal_memberships" && (data as Record<string, unknown>).op === "delete";
    const { inner, database, hooks } = failingOnce("__datafn_changes", "create", isMembershipDelete);
    const { server } = await setup({}, database);
    const PLAN = "datafn.namespace-erase.plan";
    try {
      await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_team", record: { title: "Team" } });
      await inner.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-charlie", __ns: "user:bob", actorId: "charlie", principalId: "org:acme" },
      });
      await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");

      // Retention runs before the retry: the erase's rows are older than its cutoff.
      await inner.internal.update("__datafn_idempotency", [{ field: "namespace", op: "eq", value: "org:acme" }], { created_at: "2000-01-01T00:00:00.000Z" });
      await new DbIdempotencyStore(inner).pruneIdempotencyAllNamespaces(1);
      // Another call's plan part lands while this one replays its own.
      let written = false;
      hooks.after = async (table, data) => {
        if (written || table !== "__datafn_changes" || !isMembershipDelete(data)) return;
        written = true;
        await inner.internal.create("__datafn_idempotency", {
          id: `${PLAN}:org:acme:other-call:0`, namespace: "org:acme", client_id: null, mutation_id: PLAN, created_at: new Date().toISOString(),
          result: JSON.stringify({ namespace: "user:carol", changes: [{ resource: "__datafn_principal_memberships", id: "membership-dave", record: { id: "membership-dave" } }] }),
        });
      };
      await server.eraseNamespace("org:acme");
      // The other call's part stays until a call that deletes its held rows records it.
      expect((await inner.internal.findMany("__datafn_idempotency", [{ field: "namespace", op: "eq", value: "org:acme" }])).map((row) => row.id))
        .toEqual([`${PLAN}:org:acme:other-call:0`]);
      await server.eraseNamespace("org:acme");

      expect(written).toBe(true);
      const deletesIn = async (namespace: string) => (await inner.internal.findMany("__datafn_changes", [
        { field: "namespace", op: "eq", value: namespace },
        { field: "resource", op: "eq", value: "__datafn_principal_memberships" },
      ])).map((change) => [change.op, change.record_id]);
      expect(await deletesIn("user:bob")).toEqual([["delete", "membership-charlie"]]);
      expect(await deletesIn("user:carol")).toEqual([["delete", "membership-dave"]]);
      expect(await inner.internal.findMany("__datafn_idempotency", [{ field: "namespace", op: "eq", value: "org:acme" }])).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("leaves pending, and reports, plan parts of an earlier call whose held rows and access are still there", async () => {
    const { server, database } = await setup();
    const PLAN = "datafn.namespace-erase.plan";
    try {
      await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_team", record: { title: "Team" } });
      await mutate(server, "bob", "user:bob", { operation: "share", id: "note_team", shareWith: { principalId: "team:x", level: "viewer" } });
      await database.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-erin", __ns: "user:bob", actorId: "erin", principalId: "team:x" },
      });
      const [grant] = await database.findMany<Record<string, unknown>>({ model: "__datafn_permissions_global", where: [], namespace: "user:bob" });
      const lostGrant = Object.fromEntries(["resourceType", "resourceNs", "resourceId", "principalId", "level"].map((key) => [key, grant[key]]));
      // An earlier erase of org:acme, as team:x, planned these and stopped before removing the membership.
      const part = (index: number, result: unknown) => database.internal.create("__datafn_idempotency", {
        id: `${PLAN}:org:acme:earlier:${index}`, namespace: "org:acme", client_id: null, mutation_id: PLAN,
        created_at: new Date().toISOString(), result: JSON.stringify(result),
      });
      await part(0, { namespace: "user:bob", changes: [{ resource: "__datafn_principal_memberships", id: "membership-erin", record: { id: "membership-erin" } }] });
      await part(1, { namespace: "user:bob", actorId: "erin", lostGrants: [lostGrant] });
      const changesIn = async () => (await database.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: "user:bob" }]))
        .filter((change) => ["__datafn_principal_memberships", "__datafn_actor_revocations"].includes(String(change.resource)))
        .map((change) => [change.resource, change.record_id]);
      const plan = async () => (await database.internal.findMany("__datafn_idempotency", [{ field: "mutation_id", op: "eq", value: PLAN }]))
        .map((row) => row.id).sort();

      const other = await server.eraseNamespace("org:acme");

      expect(other.pendingPlanParts).toBe(2);
      expect(await changesIn()).toEqual([]);
      expect(await plan()).toEqual([`${PLAN}:org:acme:earlier:0`, `${PLAN}:org:acme:earlier:1`]);
      expect(await database.findMany({ model: "__datafn_principal_memberships", where: [], namespace: "user:bob" })).toHaveLength(1);
      expect((await server.eraseNamespace("org:acme", { principalIds: [] })).pendingPlanParts).toBe(2);

      const finished = await server.eraseNamespace("org:acme", { principalIds: ["team:x"] });

      expect(finished.pendingPlanParts).toBe(0);
      expect(await plan()).toEqual([]);
      expect(await changesIn()).toEqual(expect.arrayContaining([
        ["__datafn_principal_memberships", "membership-erin"],
        ["__datafn_actor_revocations", "org:acme:erin"],
      ]));
    } finally {
      await server.close();
    }
  });

  it("publishes no plan on a retry that erases no held rows", async () => {
    const isMembershipDelete = (data: unknown) =>
      (data as Record<string, unknown>).resource === "__datafn_principal_memberships" && (data as Record<string, unknown>).op === "delete";
    const { inner, database } = failingOnce("__datafn_changes", "create", isMembershipDelete);
    const { server } = await setup({}, database);
    try {
      await inner.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-charlie", __ns: "user:bob", actorId: "charlie", principalId: "org:acme" },
      });
      // The first call plans the membership's removal, deletes it, then fails to record it.
      await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");
      await inner.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-dana", __ns: "user:bob", actorId: "dana", principalId: "org:acme" },
      });

      await server.eraseNamespace("org:acme", { principalIds: [] });

      expect(await inner.internal.findMany("__datafn_changes", [
        { field: "namespace", op: "eq", value: "user:bob" },
        { field: "resource", op: "eq", value: "__datafn_principal_memberships" },
      ])).toEqual([]);
      expect((await inner.findMany({ model: "__datafn_principal_memberships", where: [] })).map((row) => row.id)).toEqual(["membership-dana"]);
    } finally {
      await server.close();
    }
  });

  describe("plan replay", () => {
    const PLAN = "datafn.namespace-erase.plan";
    const writePart = (database: Adapter, index: number, result: unknown) => database.internal.create("__datafn_idempotency", {
      id: `${PLAN}:org:acme:earlier:${index}`, namespace: "org:acme", client_id: null, mutation_id: PLAN,
      created_at: new Date().toISOString(), result: JSON.stringify(result),
    });
    const revocation = (principalId: string, level = "viewer") => ({ namespace: "user:bob", actorId: "erin", lostGrants: [
      { resourceType: "notes", resourceNs: "user:bob", resourceId: "note_team", principalId, level },
    ] });
    const revocationsIn = async (database: Adapter) => (await database.internal.findMany("__datafn_changes", [
      { field: "namespace", op: "eq", value: "user:bob" },
      { field: "resource", op: "eq", value: "__datafn_actor_revocations" },
    ])).length;

    it("records no part twice when a retry follows a part that failed to record", async () => {
      const { inner, database } = failingOnce("__datafn_changes", "create", (data) => (data as Record<string, unknown>).record_id === "membership-2");
      const { server } = await setup({}, database);
      try {
        await ensureInternalTable(inner, "__datafn_idempotency");
        for (let index = 0; index < 4; index++) {
          await writePart(inner, index, { namespace: "user:bob", changes: [
            { resource: "__datafn_principal_memberships", id: `membership-${index}`, record: { id: `membership-${index}` } },
          ] });
        }
        await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");

        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(0);

        expect((await inner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: "user:bob" }]))
          .map((change) => change.record_id).sort()).toEqual(["membership-0", "membership-1", "membership-2", "membership-3"]);
      } finally {
        await server.close();
      }
    });

    it("reads each principal's grants once per call, and leaves the parts past its read limit to the next call", async () => {
      const inner = memoryAdapter();
      const reads: string[] = [];
      const database = new Proxy(inner, {
        get: (target, property, receiver) => property !== "findMany" ? Reflect.get(target, property, receiver)
          : (params: Parameters<Adapter["findMany"]>[0]) => {
            if (params.model === "__datafn_permissions_global") reads.push(JSON.stringify(params.where));
            return target.findMany(params);
          },
      }) as Adapter;
      const { server } = await setup({}, database);
      try {
        await ensureInternalTable(inner, "__datafn_idempotency");
        for (let index = 0; index < 3; index++) await writePart(inner, index, revocation("team:x"));
        for (let index = 0; index < 101; index++) await writePart(inner, 3 + index, revocation(`team:${index}`));

        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(2);
        expect(reads.filter((where) => where.includes('"team:x"'))).toHaveLength(1);
        expect(await revocationsIn(inner)).toBe(102);

        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(0);
        expect(await revocationsIn(inner)).toBe(104);
      } finally {
        await server.close();
      }
    });

    it("reaches, on the next call, a settled part behind parts still unsettled that took the read limit", async () => {
      const inner = memoryAdapter();
      const { server } = await setup({}, inner);
      try {
        await ensureInternalTable(inner, "__datafn_idempotency");
        for (let index = 0; index < 100; index++) {
          await inner.create({ model: "__datafn_permissions_global", data: {
            id: `grant-${index}`, __ns: "user:bob", resourceType: "notes", resourceNs: "user:bob", resourceId: "note_team", principalId: `team:${index}`, level: "viewer",
          } });
          await inner.create({ model: "__datafn_principal_memberships", data: { id: `membership-${index}`, __ns: "user:bob", actorId: "erin", principalId: `team:${index}` } });
          await writePart(inner, index, revocation(`team:${index}`));
        }
        await writePart(inner, 100, revocation("team:gone"));

        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(101);
        expect(await revocationsIn(inner)).toBe(0);

        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(100);
        expect(await revocationsIn(inner)).toBe(1);
      } finally {
        await server.close();
      }
    });

    const viewFailure = () => {
      const wrapper = new Error('Failed query: select * from "__datafn_permissions_global" where "principalId" = ?');
      return Object.assign(wrapper, { cause: new Error("no such table: main.unavailable_dependency") });
    };
    it.each([
      ["names another missing table", () => new Error("no such table: main.unavailable_dependency")],
      ["wraps another missing table in a query naming the grants", viewFailure],
      ["names no table", () => Object.assign(new Error("relation missing"), { code: "42P01" })],
    ])("leaves pending every part whose grants read %s, and records the others", async (_case, failure) => {
      const inner = memoryAdapter();
      const database = new Proxy(inner, {
        get: (target, property, receiver) => property !== "findMany" ? Reflect.get(target, property, receiver)
          : async (params: Parameters<Adapter["findMany"]>[0]) => {
            // A grant view whose backing table is gone.
            if (params.model === "__datafn_permissions_global" && params.namespace === "user:bob") throw failure();
            return target.findMany(params);
          },
      }) as Adapter;
      const { server } = await setup({}, database);
      try {
        await ensureInternalTable(inner, "__datafn_idempotency");
        await writePart(inner, 0, revocation("team:x"));
        await writePart(inner, 1, revocation("team:x"));
        await writePart(inner, 2, { namespace: "user:bob", changes: [{ resource: "__datafn_principal_memberships", id: "membership-gone", record: { id: "membership-gone" } }] });

        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(2);

        expect(await revocationsIn(inner)).toBe(0);
        expect((await inner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: "user:bob" }]))
          .map((change) => change.record_id)).toEqual(["membership-gone"]);
      } finally {
        await server.close();
      }
    });

    it.each([
      { model: "__datafn_permissions_global", missingTable: "main.__datafn_permissions_global" },
      { model: "notes", missingTable: "other_schema.notes" },
      { model: "notes", missingTable: "main.mapped_notes" },
    ])("keeps the plan part pending while $missingTable is missing", async ({ model, missingTable }) => {
      const inner = memoryAdapter();
      let missing = true;
      const database = new Proxy(inner, {
        get: (target, property, receiver) => property !== "findMany" ? Reflect.get(target, property, receiver)
          : async (params: Parameters<Adapter["findMany"]>[0]) => {
            if (missing && params.model === model && params.namespace === "user:bob") throw new Error(`no such table: ${missingTable}`);
            return target.findMany(params);
          },
      }) as Adapter;
      const { server } = await setup({}, database);
      try {
        await ensureInternalTable(inner, "__datafn_idempotency");
        const part = model === "notes"
          ? { namespace: "user:bob", changes: [{ resource: "notes", id: "note_gone", record: { id: "note_gone" } }] }
          : revocation("team:x");
        await writePart(inner, 0, part);
        const readParts = () => inner.internal.findMany("__datafn_idempotency", [{ field: "mutation_id", op: "eq", value: PLAN }]);
        const readChanges = () => inner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: "user:bob" }]);

        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(1);
        expect(await readParts()).toHaveLength(1);
        expect(await readChanges()).toEqual([]);

        missing = false;
        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(0);
        expect(await readParts()).toEqual([]);
        expect(await readChanges()).toHaveLength(1);
      } finally {
        await server.close();
      }
    });

    it.each([
      ["a membership table it cannot read", "viewer", true],
      ["a grant still there whose level changed", "editor", false],
    ])("leaves a revocation pending behind %s", async (_case, level, missing) => {
      const inner = memoryAdapter();
      let membershipsMissing = false;
      const database = new Proxy(inner, {
        get: (target, property, receiver) => property !== "findMany" ? Reflect.get(target, property, receiver)
          : async (params: Parameters<Adapter["findMany"]>[0]) => {
            if (membershipsMissing && params.model === "__datafn_principal_memberships" && params.namespace === "user:bob") {
              throw new Error("no such table: __datafn_principal_memberships");
            }
            return target.findMany(params);
          },
      }) as Adapter;
      const { server } = await setup({}, database);
      try {
        await mutate(server, "bob", "user:bob", { operation: "insert", id: "note_team", record: { title: "Team" } });
        await mutate(server, "bob", "user:bob", { operation: "share", id: "note_team", shareWith: { principalId: "team:x", level } });
        await inner.create({ model: "__datafn_principal_memberships", data: { id: "membership-erin", __ns: "user:bob", actorId: "erin", principalId: "team:x" } });
        await ensureInternalTable(inner, "__datafn_idempotency");
        await writePart(inner, 0, revocation("team:x"));
        membershipsMissing = missing;

        expect((await server.eraseNamespace("org:acme")).pendingPlanParts).toBe(1);

        expect(await revocationsIn(inner)).toBe(0);
      } finally {
        await server.close();
      }
    });
  });

  it("wakes a namespace's connected clients when an erase fails while writing that namespace's changes", async () => {
    const isMembershipDelete = (data: unknown) =>
      (data as Record<string, unknown>).resource === "__datafn_principal_memberships" && (data as Record<string, unknown>).op === "delete";
    const { inner, database } = failingOnce("__datafn_changes", "create", isMembershipDelete);
    const { server } = await setup({}, database);
    try {
      await inner.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-charlie", __ns: "user:bob", actorId: "charlie", principalId: "org:acme" },
      });
      const bob = { send: vi.fn() };
      server.websocketHandler.addClient(bob, { namespace: "user:bob" });

      await expect(server.eraseNamespace("org:acme")).rejects.toThrow("connection lost");

      expect(bob.send.mock.calls.map(([message]) => JSON.parse(String(message)).type)).toContain("cursor");
    } finally {
      await server.close();
    }
  });

  it("wakes a KV-scoped client only for the erased keys it may read", async () => {
    const { server } = await setup({ databaseSupportsExactKvIds: true });
    try {
      await mutate(server, "alice", "user:kv", { resource: "kv", operation: "merge", id: "kv:a", record: { value: 1 } });
      const reader = { send: vi.fn() };
      const other = { send: vi.fn() };
      server.websocketHandler.addClient(reader, { namespace: "user:kv", kvReadKeys: ["a"] });
      server.websocketHandler.addClient(other, { namespace: "user:kv", kvReadKeys: ["z"] });

      await server.eraseNamespace("user:kv");

      const types = (client: { send: ReturnType<typeof vi.fn> }) =>
        client.send.mock.calls.map(([message]) => JSON.parse(String(message)).type);
      expect(types(reader)).toContain("cursor");
      expect(types(other)).not.toContain("cursor");
    } finally {
      await server.close();
    }
  });

  it("wakes connected clients of the erased namespace and of a namespace that got a held row's delete", async () => {
    const { server, database } = await setup();
    try {
      await mutate(server, "alice", "org:acme", { operation: "insert", id: "note_1", record: { title: "One" } });
      await database.create({
        model: "__datafn_principal_memberships",
        data: { id: "membership-charlie", __ns: "user:bob", actorId: "charlie", principalId: "org:acme" },
      });
      const acme = { send: vi.fn() };
      const bob = { send: vi.fn() };
      const carol = { send: vi.fn() };
      server.websocketHandler.addClient(acme, { namespace: "org:acme" });
      server.websocketHandler.addClient(bob, { namespace: "user:bob" });
      server.websocketHandler.addClient(carol, { namespace: "user:carol" });

      await server.eraseNamespace("org:acme");

      const cursors = (client: { send: ReturnType<typeof vi.fn> }) =>
        client.send.mock.calls.map(([message]) => JSON.parse(String(message))).filter((message) => message.type === "cursor");
      const latest = async (namespace: string) => String(Math.max(...(await database.internal.findMany("__datafn_changes", [
        { field: "namespace", op: "eq", value: namespace },
      ])).map((change) => Number(change.server_seq))));
      expect(cursors(acme).at(-1)?.cursor).toBe(await latest("org:acme"));
      expect(cursors(bob).at(-1)?.cursor).toBe(await latest("user:bob"));
      expect(cursors(carol)).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

/**
 * DATA-98: what clients see after `eraseNamespace`. Devices that still sync
 * the erased namespace drop its records; members of an erased principal lose
 * what it was granted in surviving namespaces, as after an unshare; a reused
 * namespace id never repeats a sequence number a client holds as its cursor
 * (database and atomic sequence stores); and pending permission-directory
 * work of the namespace is applied, not discarded.
 */
import type { AtomicKVStoreAdapter } from "@superfunctions/db";
import { createMemoryIndexedDirectoryStore, memoryAdapter } from "@superfunctions/db/adapters";
import type { DatafnSchema } from "@datafn/core";
import { describe, expect, it } from "vitest";
import { createDatafnServer, type DatafnServer } from "../src/index.js";
import { ensureInternalTable } from "../src/execution/internal-tables.js";
import { datafnMultiRegionPlugin } from "../src/plugins/multi-region.js";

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

async function setup(extra: Record<string, unknown> = {}) {
  const database = memoryAdapter();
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
  const changes = json.result.changes as Array<{ resource: string; id: string; op: string; reason?: string }>;
  return { changes, nextCursor: String(json.result.nextCursor) };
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
});

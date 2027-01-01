import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Adapter } from "@superfunctions/db";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { createDatafnServer } from "../../../server.js";
import type { DatafnSchema } from "../../../core-types.js";
import { applyInactivePropagation, collectDeletePropagationSeeds } from "../relations.js";
import {
  recomputeAncestorInactive,
  recomputeAncestorInactiveAll,
} from "../../migration/ancestor-inactive.js";

const schema = {
  resources: [
    {
      name: "goals",
      version: 1,
      idPrefix: "goal:",
      capabilities: ["archivable"],
      fields: [
        { name: "label", type: "string" as const, required: false },
        { name: "parentId", type: "string" as const, required: false },
        { name: "parentPath", type: "string" as const, required: false },
      ],
    },
    {
      name: "tasks",
      version: 1,
      idPrefix: "task:",
      fields: [
        { name: "title", type: "string" as const, required: false },
        { name: "goalId", type: "string" as const, required: false },
      ],
    },
  ],
  relations: [
    {
      from: "goals",
      to: "goals",
      type: "htree",
      relation: "children",
      inverse: "parent",
      fkField: "parentId",
      pathField: "parentPath",
      inheritsInactive: true,
    },
    {
      from: "tasks",
      to: "goals",
      type: "many-one",
      relation: "goal",
      inverse: "tasks",
      fkField: "goalId",
      inheritsInactive: true,
    },
  ],
} satisfies DatafnSchema;

const NS = "ns:1";

describe("isAncestorInactive as a system field (server)", () => {
  let db: any;
  let server: any;

  const post = async (path: string, payload: Record<string, unknown>) => {
    const req = new Request(`http://localhost/datafn/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const res = await server.router.handle(req, {});
    return { res, body: await res.json() };
  };

  const insert = (resource: string, id: string, record: Record<string, unknown>, mutationId = id) =>
    post("mutation", { resource, version: 1, operation: "insert", clientId: "c1", mutationId, id, record });

  const get = (model: string, id: string) =>
    db.findOne({ model, where: [{ field: "id", operator: "eq", value: id }], namespace: NS });

  beforeEach(async () => {
    db = memoryAdapter();
    await db.initialize();
    server = await createDatafnServer({
      allowUnknownResources: true,
      debug: true,
      schema,
      database: db,
      namespaceProvider: { getNamespace: () => NS },
    });
  });

  afterEach(async () => {
    await server?.close?.();
  });

  it("persists the injected field with default false without a consumer declaration", async () => {
    const res = await insert("goals", "goal:1", { label: "Root", parentPath: "" });
    expect(res.body.ok).toBe(true);
    expect((await get("goals", "goal:1")).isAncestorInactive).toBe(false);

    const task = await insert("tasks", "task:1", { title: "t", goalId: "goal:1" });
    expect(task.body.ok).toBe(true);
    expect((await get("tasks", "task:1")).isAncestorInactive).toBe(false);
  });

  it("rejects public writes to isAncestorInactive on the mutation endpoint", async () => {
    await insert("goals", "goal:1", { label: "Root", parentPath: "" });

    for (const operation of ["insert", "merge", "replace"]) {
      const { res, body } = await post("mutation", {
        resource: "goals",
        version: 1,
        operation,
        clientId: "c1",
        mutationId: `bad-${operation}`,
        id: operation === "insert" ? `goal:new-${operation}` : "goal:1",
        record: { label: "x", isAncestorInactive: true },
      });
      expect(res.status, operation).not.toBe(200);
      expect(body.ok, operation).toBe(false);
      expect(JSON.stringify(body)).toContain("read-only");
    }
    expect((await get("goals", "goal:1")).isAncestorInactive).toBe(false);
    expect(await get("goals", "goal:new-insert")).toBeNull();
  });

  it("does not affect resources that do not own the field", async () => {
    const { body } = await post("mutation", {
      resource: "goals",
      version: 1,
      operation: "insert",
      clientId: "c1",
      mutationId: "ok",
      id: "goal:ok",
      record: { label: "fine", parentPath: "" },
    });
    expect(body.ok).toBe(true);
  });

  it("rejects public writes to isAncestorInactive on the push endpoint", async () => {
    const { body } = await post("push", {
      clientId: "c1",
      mutations: [
        {
          resource: "goals",
          version: 1,
          operation: "insert",
          clientId: "c1",
          mutationId: "p1",
          id: "goal:p1",
          record: { label: "pushed", parentPath: "", isAncestorInactive: true },
        },
      ],
    });
    expect(JSON.stringify(body)).toContain("read-only");
    expect(await get("goals", "goal:p1")).toBeNull();
  });

  it("propagates across many-one relations and filters dependents by default", async () => {
    await insert("goals", "goal:1", { label: "Root", parentPath: "" });
    await insert("tasks", "task:1", { title: "t", goalId: "goal:1" });

    const archive = await post("mutation", {
      resource: "goals",
      version: 1,
      operation: "archive",
      clientId: "c1",
      mutationId: "arch",
      id: "goal:1",
    });
    expect(archive.body.ok).toBe(true);
    expect((await get("tasks", "task:1")).isAncestorInactive).toBe(true);

    const hidden = await post("query", { resource: "tasks", version: 1 });
    expect(hidden.body.result.data).toEqual([]);
    const shown = await post("query", {
      resource: "tasks",
      version: 1,
      metadata: { includeAncestorInactive: true },
    });
    expect(shown.body.result.data.map((t: any) => t.id)).toEqual(["task:1"]);
  });

  describe("rows linked by the parent field alone", () => {
    /** Rows as an older version left them: written without propagation. */
    const seed = async (...rows: Array<{ id: string } & Record<string, unknown>>) => {
      for (const row of rows) {
        await db.create({ model: "goals", namespace: NS, data: { __ns: NS, isAncestorInactive: false, ...row } });
      }
    };
    let mutations = 0;
    const mutate = async (route: string, operation: string, id: string, extra: Record<string, unknown> = {}) => {
      const mutation = { resource: "goals", version: 1, clientId: "c1", mutationId: `linked-${++mutations}`, operation, id, ...extra };
      const { body } = await post(route, route === "push" ? { clientId: "c1", mutations: [mutation] } : mutation);
      expect(body, JSON.stringify(body)).toMatchObject({ ok: true });
      if (route === "push") expect(body.result.errors ?? []).toEqual([]);
    };
    const expectInactive = async (expected: Record<string, boolean>, repairs = 0) => {
      for (const [id, inactive] of Object.entries(expected)) {
        expect((await get("goals", id)).isAncestorInactive, id).toBe(inactive);
      }
      expect(await recomputeAncestorInactive(db, schema, { namespace: NS })).toMatchObject({ updated: repairs });
    };

    it.each(["mutation", "push"])("archives and restores a linked branch through %s", async (route) => {
      await seed(
        { id: "goal:root", parentPath: "" },
        { id: "goal:stored", parentPath: "goal:root", parentId: "goal:root" },
        { id: "goal:linked", parentId: "goal:stored" },
        { id: "goal:leaf", parentId: "goal:linked", parentPath: null },
      );
      for (const [operation, inactive] of [["archive", true], ["unarchive", false]] as const) {
        await mutate(route, operation, "goal:root");
        await expectInactive({ "goal:stored": inactive, "goal:linked": inactive, "goal:leaf": inactive });
      }
    });

    it.each(["mutation", "push"])("refreshes a linked branch after insert, move, relate, unrelate and delete through %s", async (route) => {
      await seed(
        { id: "goal:active", parentPath: "" },
        { id: "goal:archived", parentPath: "", isArchived: true },
        { id: "goal:linked", parentId: "goal:late" },
        { id: "goal:leaf", parentId: "goal:linked" },
      );
      const expectBranch = (inactive: boolean) => expectInactive({ "goal:linked": inactive, "goal:leaf": inactive });
      await mutate(route, "insert", "goal:late", { record: { parentPath: "", isArchived: true } });
      await expectBranch(true);
      await mutate(route, "merge", "goal:linked", { record: { parentId: "goal:active" } });
      await expectBranch(false);
      await mutate(route, "merge", "goal:linked", { record: { parentId: "goal:archived" } });
      await expectBranch(true);
      await mutate(route, "relate", "goal:active", { relations: { children: [{ $ref: "goal:linked" }] } });
      await expectBranch(false);
      await mutate(route, "relate", "goal:archived", { relations: { children: [{ $ref: "goal:linked" }] } });
      await expectBranch(true);
      await mutate(route, "unrelate", "goal:archived", { relations: { children: [{ $ref: "goal:linked" }] } });
      await expectBranch(false);

      await seed({ id: "goal:left", parentId: "goal:late", isAncestorInactive: true });
      await mutate(route, "delete", "goal:late");
      expect((await get("goals", "goal:left")).isAncestorInactive).toBe(false);
    });

    it("does not let a cycle of links keep its rows inactive", async () => {
      await seed({ id: "goal:a", parentId: "goal:b" }, { id: "goal:b", parentId: "goal:a" }, { id: "goal:c", parentId: "goal:a" });
      for (const [operation, inactive] of [["archive", true], ["unarchive", false]] as const) {
        await mutate("mutation", operation, "goal:a");
        expect((await get("goals", "goal:a")).isAncestorInactive).toBe(false);
        expect((await get("goals", "goal:c")).isAncestorInactive).toBe(inactive);
      }
    });

    it.each([undefined, ""])("shows a self-linked row with path %s again after unarchiving", async (parentPath) => {
      await seed({ id: "goal:self", parentId: "goal:self", parentPath });
      await mutate("mutation", "archive", "goal:self");
      await mutate("mutation", "unarchive", "goal:self");
      const { body } = await post("query", { resource: "goals", version: 1 });
      expect(body.result.data).toMatchObject([{ id: "goal:self" }]);
    });

    it("inherits inactivity from a stored root with a stale link back to the child", async () => {
      await seed({ id: "goal:root", parentPath: "", parentId: "goal:child", isArchived: true });
      await mutate("mutation", "insert", "goal:child", { record: { parentId: "goal:root" } });
      expect(await get("goals", "goal:child")).toMatchObject({ isAncestorInactive: true });
      await mutate("mutation", "unarchive", "goal:root");
      for (const id of ["goal:root", "goal:child"]) {
        expect(await get("goals", id)).toMatchObject({ isAncestorInactive: false });
      }
    });

    it("does not inherit from a descendant placed below a pathless row", async () => {
      await seed(
        { id: "goal:root", parentId: "goal:child" },
        { id: "goal:child", parentPath: "goal:root", parentId: "goal:root" },
      );
      await mutate("mutation", "archive", "goal:root");
      expect(await get("goals", "goal:child")).toMatchObject({ isAncestorInactive: true });
      await mutate("mutation", "unarchive", "goal:root");
      for (const id of ["goal:root", "goal:child"]) {
        expect(await get("goals", id)).toMatchObject({ isAncestorInactive: false });
      }
    });

    it("finds descendants inserted before their parent's flag changes", async () => {
      await seed(
        { id: "goal:root", isArchived: true, parentPath: "" },
        { id: "goal:branch", parentId: "goal:root" },
      );
      const findMany = db.findMany.bind(db);
      let inserted = false;
      vi.spyOn(db, "findMany").mockImplementation(async (...args) => {
        const rows = await findMany(...args);
        if (!inserted && (args[0] as { model: string }).model === "goals") {
          inserted = true;
          await seed({ id: "goal:late", parentId: "goal:branch" });
        }
        return rows;
      });
      await applyInactivePropagation(db, schema, [{ resource: "goals", id: "goal:root" }], NS);
      expect(await get("goals", "goal:late")).toMatchObject({ isAncestorInactive: true });
    });

    it.each(["archive", "delete"])("bounds tree reads during %s propagation", async (operation) => {
      const ids = Array.from({ length: 8 }, (_, index) => `goal:chain-${index}`);
      await seed(...ids.map((id, index) => ({
        id,
        parentId: ids[index - 1] ?? "goal:root",
        isAncestorInactive: operation === "delete",
      })));
      const root = { resource: "goals", id: "goal:root" };
      if (operation === "archive") await seed({ id: root.id, isArchived: true, parentPath: "" });
      const seeds = operation === "archive" ? [root] : await collectDeletePropagationSeeds(db, schema, root, [], NS);
      const findMany = vi.spyOn(db, "findMany");
      const changes = await applyInactivePropagation(db, schema, seeds, NS);
      const fullReads = findMany.mock.calls.map(([input]) => input as { model: string; where: unknown[] })
        .filter(({ model, where }) => model === "goals" && where.length === 0);
      expect(fullReads.length).toBeLessThanOrEqual(1);
      expect(changes.map(({ id, record }) => [id, record?.isAncestorInactive]))
        .toEqual(ids.map((id) => [id, operation === "archive"]));
    });

    it.each([true, false])("finds linked rows after a delete with parent field declared: %s", async (declared) => {
      const deleteSchema = declared ? schema : {
        ...schema,
        resources: schema.resources.map((resource) => ({
          ...resource,
          fields: resource.fields.filter(({ name }) => name !== "parentId"),
        })),
      };
      const rows = [
        { id: "goal:linked", parentId: "goal:gone" },
        { id: "goal:stored", parentId: "goal:gone", parentPath: "goal:gone" },
        { id: "goal:unrelated", parentId: "goal:other" },
      ];
      const findMany = vi.fn(async ({ where }: { where: Array<{ value: unknown }> }) => {
        if (!where.length) return rows;
        if (!declared) throw new Error("column parentId does not exist");
        return rows.filter((row) => row.parentId === where[0].value);
      });
      const adapter = { findMany } as unknown as Adapter;
      expect(await collectDeletePropagationSeeds(adapter, deleteSchema, { resource: "goals", id: "goal:gone" }, [], NS))
        .toEqual([{ resource: "goals", id: "goal:linked" }]);
      expect(findMany).toHaveBeenCalledExactlyOnceWith({
        model: "goals",
        where: declared ? [{ field: "parentId", operator: "eq", value: "goal:gone" }] : [],
        namespace: NS,
      });
    });

    it("clears inherited flags when a later merge closes a cycle", async () => {
      await seed({ id: "goal:a", parentPath: null }, { id: "goal:b", parentId: "goal:a" });
      await mutate("mutation", "archive", "goal:a");
      expect((await get("goals", "goal:b")).isAncestorInactive).toBe(true);
      await mutate("mutation", "merge", "goal:a", { record: { parentId: "goal:b" } });
      await mutate("mutation", "unarchive", "goal:a");
      for (const id of ["goal:a", "goal:b"]) expect((await get("goals", id)).isAncestorInactive, id).toBe(false);
    });

    it("keeps the earlier flag of a row with a stored path and a link to another row", async () => {
      await seed(
        { id: "goal:root", parentPath: "" },
        { id: "goal:stale", parentPath: "goal:root", parentId: "goal:late" },
        { id: "goal:own-root", parentPath: "", parentId: "goal:late" },
      );
      await mutate("mutation", "insert", "goal:late", { record: { parentPath: "", isArchived: true } });
      const flags = async () => [(await get("goals", "goal:stale")).isAncestorInactive, (await get("goals", "goal:own-root")).isAncestorInactive];
      expect(await flags()).toEqual([false, false]);
      await mutate("mutation", "delete", "goal:late");
      expect(await flags()).toEqual([false, false]);
    });
  });

  describe("recomputeAncestorInactive", () => {
    beforeEach(async () => {
      await insert("goals", "goal:1", { label: "Root", parentPath: "" });
      await insert("goals", "goal:2", { label: "Child", parentId: "goal:1", parentPath: "goal:1" });
      await insert("goals", "goal:3", { label: "Grand", parentId: "goal:2", parentPath: "goal:1-goal:2" });
      await insert("tasks", "task:1", { title: "t", goalId: "goal:3" });
      await insert("tasks", "task:2", { title: "u", goalId: "goal:1" });
    });

    const corrupt = async () => {
      await db.update({
        model: "goals",
        where: [{ field: "id", operator: "eq", value: "goal:1" }],
        data: { isArchived: true },
        namespace: NS,
      });
      await db.update({
        model: "tasks",
        where: [{ field: "id", operator: "eq", value: "task:2" }],
        data: { isAncestorInactive: true },
        namespace: NS,
      });
      await db.update({
        model: "goals",
        where: [{ field: "id", operator: "eq", value: "goal:1" }],
        data: { isArchived: false },
        namespace: NS,
      });
      await db.update({
        model: "goals",
        where: [{ field: "id", operator: "eq", value: "goal:2" }],
        data: { isArchived: true },
        namespace: NS,
      });
    };

    it("converges stale values across the hierarchy and is idempotent", async () => {
      await corrupt();
      expect((await get("goals", "goal:3")).isAncestorInactive).toBe(false);
      expect((await get("tasks", "task:2")).isAncestorInactive).toBe(true);

      const first = await recomputeAncestorInactiveAll(db, schema, { namespace: NS, batchSize: 2 });
      expect(first.updated).toBeGreaterThan(0);

      expect((await get("goals", "goal:1")).isAncestorInactive).toBe(false);
      expect((await get("goals", "goal:2")).isAncestorInactive).toBe(false);
      expect((await get("goals", "goal:3")).isAncestorInactive).toBe(true);
      expect((await get("tasks", "task:1")).isAncestorInactive).toBe(true);
      expect((await get("tasks", "task:2")).isAncestorInactive).toBe(false);

      const second = await recomputeAncestorInactiveAll(db, schema, { namespace: NS });
      expect(second.updated).toBe(0);
      expect(second.sweeps).toBe(1);
      expect(second.converged).toBe(true);
    });

    it("repairs reverse-id hierarchies in one sweep and verifies them on the next", async () => {
      await insert("goals", "goal:z", { label: "Root", parentPath: "" });
      await insert("goals", "goal:y", { label: "L1", parentId: "goal:z", parentPath: "goal:z" });
      await insert("goals", "goal:x", { label: "L2", parentId: "goal:y", parentPath: "goal:z-goal:y" });
      await insert("goals", "goal:w", { label: "L3", parentId: "goal:x", parentPath: "goal:z-goal:y-goal:x" });
      await db.update({
        model: "goals",
        where: [{ field: "id", operator: "eq", value: "goal:z" }],
        data: { isArchived: true },
        namespace: NS,
      });

      const capped = await recomputeAncestorInactiveAll(db, schema, { namespace: NS, maxSweeps: 1 });
      expect(capped.converged).toBe(false);
      expect(capped.sweeps).toBe(1);
      expect((await get("goals", "goal:y")).isAncestorInactive).toBe(true);
      expect((await get("goals", "goal:w")).isAncestorInactive).toBe(true);

      const full = await recomputeAncestorInactiveAll(db, schema, { namespace: NS });
      expect(full.converged).toBe(true);
      expect(full.sweeps).toBe(1);
      expect((await get("goals", "goal:x")).isAncestorInactive).toBe(true);
      expect((await get("goals", "goal:w")).isAncestorInactive).toBe(true);
    });

    it("skips rows changed by a concurrent propagation instead of overwriting or aborting", async () => {
      await corrupt();
      let raced = false;
      const racing = {
        ...db,
        findMany: async (params: Record<string, unknown>) => {
          const rows = await db.findMany(params);
          if (!raced && params.model === "tasks") {
            raced = true;
            await db.update({
              model: "tasks",
              where: [{ field: "id", operator: "eq", value: "task:2" }],
              data: { isAncestorInactive: false },
              namespace: NS,
            });
          }
          return rows;
        },
      };

      const result = await recomputeAncestorInactive(racing, schema, { namespace: NS });
      expect(raced).toBe(true);
      expect(result.nextCursor).toBeNull();
      expect(result.updated).toBe(2);
      expect((await get("tasks", "task:2")).isAncestorInactive).toBe(false);
      expect((await get("tasks", "task:1")).isAncestorInactive).toBe(true);
      expect((await get("goals", "goal:3")).isAncestorInactive).toBe(true);
    });

    it("guards legacy null rows against concurrent propagation too", async () => {
      await db.update({
        model: "tasks",
        where: [{ field: "id", operator: "eq", value: "task:2" }],
        data: { isAncestorInactive: null },
        namespace: NS,
      });
      let raced = false;
      const racing = {
        ...db,
        findMany: async (params: Record<string, unknown>) => {
          const rows = await db.findMany(params);
          if (!raced && params.model === "tasks") {
            raced = true;
            await db.update({
              model: "tasks",
              where: [{ field: "id", operator: "eq", value: "task:2" }],
              data: { isAncestorInactive: true },
              namespace: NS,
            });
          }
          return rows;
        },
      };

      await recomputeAncestorInactive(racing, schema, { namespace: NS });
      expect(raced).toBe(true);
      expect((await get("tasks", "task:2")).isAncestorInactive).toBe(true);

      const settled = await recomputeAncestorInactive(db, schema, { namespace: NS });
      expect(settled.updated).toBe(1);
      expect((await get("tasks", "task:2")).isAncestorInactive).toBe(false);
    });

    it("rejects a stale cycle instead of falsely reporting convergence", async () => {
      await db.update({ model: "goals", where: [{ field: "id", operator: "eq", value: "goal:1" }],
        data: { parentId: "goal:3", isAncestorInactive: true }, namespace: NS });
      await expect(recomputeAncestorInactiveAll(db, schema, { namespace: NS })).rejects.toThrow("cycle detected");
    });

    it("rejects missing parents and traversal bounds explicitly", async () => {
      await expect(recomputeAncestorInactiveAll(db, schema, { namespace: NS, maxGraphNodes: 1 })).rejects.toThrow("maxGraphNodes exceeded");
      await db.update({ model: "goals", where: [{ field: "id", operator: "eq", value: "goal:1" }],
        data: { parentId: "goal:missing" }, namespace: NS });
      await expect(recomputeAncestorInactiveAll(db, schema, { namespace: NS })).rejects.toThrow("missing parent");
    });

    it("does not declare convergence when every mismatch loses its write race", async () => {
      await corrupt();
      const racing = { ...db, updateMany: async () => 0 };
      const result = await recomputeAncestorInactiveAll(racing, schema, { namespace: NS, maxSweeps: 1 });
      expect(result.updated).toBe(0);
      expect(result.skipped).toBeGreaterThan(0);
      expect(result.converged).toBe(false);
    });

    it("rejects unbounded or fractional limits before scanning", async () => {
      for (const batchSize of [NaN, Infinity, 0, 1.5]) {
        await expect(recomputeAncestorInactive(db, schema, { namespace: NS, batchSize })).rejects.toThrow("positive safe integers");
      }
    });

    it("normalizes legacy non-boolean stored values", async () => {
      for (const [id, value] of [["task:1", 0], ["task:2", "false"]] as const) {
        await db.update({
          model: "tasks",
          where: [{ field: "id", operator: "eq", value: id }],
          data: { isAncestorInactive: value },
          namespace: NS,
        });
      }
      const result = await recomputeAncestorInactiveAll(db, schema, { namespace: NS });
      expect(result.converged).toBe(true);
      expect(result.updated).toBe(2);
      expect((await get("tasks", "task:1")).isAncestorInactive).toBe(false);
      expect((await get("tasks", "task:2")).isAncestorInactive).toBe(false);
    });

    it("is resumable through cursors and bounded by batchSize", async () => {
      await corrupt();
      const visited: string[] = [];
      let cursor = null;
      let calls = 0;
      do {
        const result = await recomputeAncestorInactive(db, schema, { namespace: NS, batchSize: 2, cursor });
        expect(result.scanned).toBeLessThanOrEqual(2);
        if (result.nextCursor) visited.push(`${result.nextCursor.resource}:${result.nextCursor.afterId}`);
        cursor = result.nextCursor;
        calls += 1;
      } while (cursor !== null);
      expect(calls).toBeGreaterThanOrEqual(3);
      expect(visited[0]).toBe("goals:goal:2");
    });

    it("dryRun reports but does not write", async () => {
      await corrupt();
      const result = await recomputeAncestorInactive(db, schema, { namespace: NS, dryRun: true });
      expect(result.updated).toBeGreaterThan(0);
      expect((await get("tasks", "task:2")).isAncestorInactive).toBe(true);
    });

    it("scans every owning resource exactly once per sweep", async () => {
      const result = await recomputeAncestorInactive(db, schema, { namespace: NS });
      expect(result.scanned).toBe(5);
      expect(result.nextCursor).toBeNull();
    });
  });
});

describe("polymorphic ancestor repair", () => {
  it.each([undefined, "parentKind"])("uses the stored resource discriminator (%s)", async (fkResourceField) => {
    const { resolveAuthoritativeAncestorInactive } = await import("../../migration/ancestor-state.js");
    const db = memoryAdapter();
    const polymorphic: DatafnSchema = { resources: ["child", "folder", "project"].map((name) => ({ name, version: 1, fields: [] })),
      relations: [{ from: "child", to: ["folder", "project"], relation: "parent", inverse: "children", type: "many-one", fkField: "parentId", fkResourceField, inheritsInactive: true }] };
    await db.create({ model: "folder", data: { id: "plain-id", isArchived: true }, namespace: NS });
    const row = { id: "child:1", parentId: "plain-id", [fkResourceField ?? "parentResource"]: "folder" };
    await expect(resolveAuthoritativeAncestorInactive(db, polymorphic, "child", row, NS, 10)).resolves.toBe(true);
    await expect(resolveAuthoritativeAncestorInactive(db, polymorphic, "child", { ...row, [fkResourceField ?? "parentResource"]: "outsider" }, NS, 10)).rejects.toThrow("invalid parent resource discriminator");
  });
});

/**
 * DATA-250: a transact request updates the search index after it commits.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { createDatafnServer } from "../../server.js";
import type { DatafnSchema } from "../../core-types.js";
import type { SearchProvider } from "../../search-provider.js";
import { createMemorySearchProvider } from "../../testing.js";
import { REVISIONS_TABLE } from "../revisions.js";

const resource = "tasks";
const schema: DatafnSchema = {
  version: 1,
  resources: [{
    name: resource,
    version: 1,
    capabilities: ["trash"],
    fields: [{ name: "title", type: "string", required: true }],
  }],
  relations: [],
};

const childResource = "comments";
/** Deleting a task also writes the comments that name it, as `policy` says. */
const withComments = (policy: "cascade" | "setNull"): DatafnSchema => ({
  ...schema,
  resources: [...schema.resources, {
    name: childResource,
    version: 1,
    fields: [{ name: "title", type: "string", required: true }, { name: "taskId", type: "string", required: false }],
  }],
  relations: [{ from: childResource, to: resource, type: "many-one", relation: "task", fkField: "taskId", onDelete: policy }],
});

type Step = { id: string; operation: string; title?: string; mutationId?: string };
type Server = Awaited<ReturnType<typeof createDatafnServer>>;

let server: Server | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function open({ revisions = true, search = true, serverSchema = schema }: {
  revisions?: boolean; search?: boolean; serverSchema?: DatafnSchema;
} = {}) {
  const adapter = memoryAdapter();
  // A copy, so that a test can replace internal writes outside the adapter's own queue.
  const db = { ...adapter, internal: { ...adapter.internal } };
  await db.initialize();
  const events: string[] = [];
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation(async (work, options) => {
    const result = await transaction(work, options);
    events.push("commit");
    return result;
  });
  const memory = createMemorySearchProvider();
  const updateIndices = vi.fn<SearchProvider["updateIndices"]>(async (params) => {
    events.push("index");
    await memory.updateIndices(params);
  });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  server = await createDatafnServer({
    allowUnknownResources: true,
    schema: serverSchema,
    database: db,
    observability: { logger },
    revisions: { enabled: revisions },
    ...(search ? { searchProvider: { ...memory, updateIndices } } : {}),
  });
  const { router } = server;

  const post = async (endpoint: string, body: object) => {
    const response = await router.handle(new Request(`http://localhost/datafn/${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() as any };
  };
  const mutation = ({ id, operation, title, mutationId }: Step) => ({
    resource, id, operation, version: 1,
    ...(mutationId ? { clientId: "search-client", mutationId } : {}),
    ...(title === undefined ? {} : { record: { title } }),
  });
  const transact = (steps: Step[], atomic = true) => post("transact", { atomic, steps: steps.map(mutation) });
  const mutate = async (step: Step) => {
    const { body } = await post("mutation", mutation(step));
    expect(body.result.ok).toBe(true);
    return body.result.rev as number;
  };
  const seed = async (...ids: string[]) => {
    for (const id of ids) await mutate({ id, operation: "insert", title: `Seed ${id}` });
    updateIndices.mockClear();
    events.length = 0;
  };
  const updates = () => updateIndices.mock.calls.map(([params]) => params);
  const find = (query: string, target = resource) => memory.search({ resource: target, query });
  /** Holds the next call to the provider until `release`. */
  const holdNextUpdate = () => {
    let reached!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    updateIndices.mockImplementationOnce(async (params) => {
      reached();
      await released;
      await memory.updateIndices(params);
    });
    return { held, release };
  };
  /** Runs `during` while the transact's search update is held in the provider. */
  const whileHeld = async (pending: Promise<unknown>, hold: ReturnType<typeof holdNextUpdate>, during: () => Promise<unknown>) => {
    try {
      await Promise.race([hold.held, pending.then(() => { throw new Error("Expected another search update"); })]);
      await during();
    } finally {
      hold.release();
    }
  };
  return {
    db, events, find, holdNextUpdate, logger, mutate, post, seed, transact, updateIndices, updates, whileHeld,
    index: memory.updateIndices,
  };
}

describe("transact search index updates", () => {
  it("sends each written record once, with its stored row and revision, after the commit", async () => {
    const { events, seed, transact, updates } = await open();
    await seed("merged", "trashed", "deleted");

    const { body } = await transact([
      { id: "inserted", operation: "insert", title: "New" },
      { id: "merged", operation: "merge", title: "Changed" },
      { id: "trashed", operation: "trash" },
      { id: "deleted", operation: "delete" },
    ]);

    expect(body.result.ok).toBe(true);
    expect(body.result.results.map(({ rev }: { rev: number }) => rev)).toEqual([1, 2, 2, 2]);
    expect(events).toEqual(["commit", "index", "index", "index", "index"]);
    expect(updates()).toMatchObject([
      { resource, operation: "upsert", records: [{ id: "inserted", title: "New", revision: 1 }], revisions: { inserted: 1 } },
      { resource, operation: "upsert", records: [{ id: "merged", title: "Changed", revision: 2 }], revisions: { merged: 2 } },
      { resource, operation: "upsert", records: [{ id: "trashed", title: "Seed trashed", revision: 2 }], revisions: { trashed: 2 } },
      { resource, operation: "delete", records: [{ id: "deleted" }], revisions: { deleted: 2 } },
    ]);
    expect(updates()[2]!.records[0]!.trashedAt).toBeTruthy();
  });

  it("does not repeat an unchanged row from an adapter that returns null-prototype records", async () => {
    const { db, find, logger, transact, updates } = await open();
    const findOne = db.findOne.bind(db);
    vi.spyOn(db, "findOne").mockImplementation(async (query) => {
      const row = await findOne(query);
      return row && query.model === resource ? Object.assign(Object.create(null), row) : row;
    });

    const { body } = await transact([{ id: "task", operation: "insert", title: "Unchanged" }]);

    expect(body.result.ok).toBe(true);
    expect(updates()).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
    await expect(find("Unchanged")).resolves.toEqual(["task"]);
  });

  it.each([true, false])("sends only the final state of a record several steps wrote (atomic: %s)", async (atomic) => {
    const { transact, updates } = await open();
    const { body } = await transact([
      { id: "kept", operation: "insert", title: "First" },
      { id: "gone", operation: "insert", title: "Short-lived" },
      { id: "kept", operation: "merge", title: "Second" },
      { id: "gone", operation: "delete" },
    ], atomic);

    expect(body.result.ok).toBe(true);
    expect(updates()).toHaveLength(2);
    expect(updates()).toMatchObject([
      { operation: "upsert", records: [{ id: "kept", title: "Second" }], revisions: { kept: 2 } },
      { operation: "delete", records: [{ id: "gone" }], revisions: { gone: 2 } },
    ]);
  });

  it("sends nothing when the transaction rolls back", async () => {
    const { find, seed, transact, updateIndices } = await open();
    await seed("existing");
    const { body } = await transact([
      { id: "existing", operation: "merge", title: "Rolled back" },
      { id: "existing", operation: "insert", title: "Duplicate" },
    ]);

    expect(body.result).toMatchObject({ ok: false, error: { code: "TRANSACTION_ROLLED_BACK" } });
    expect(updateIndices).not.toHaveBeenCalled();
    await expect(find("Seed existing")).resolves.toEqual(["existing"]);
  });

  it("updates every stored step of a non-atomic request with a failed step", async () => {
    const { seed, transact, updates } = await open();
    await seed("existing");
    const { body } = await transact([
      { id: "before", operation: "insert", title: "Before" },
      { id: "existing", operation: "insert", title: "Duplicate" },
      { id: "after", operation: "insert", title: "After" },
    ], false);

    expect(body.result.ok).toBe(false);
    expect(updates().map(({ records }) => records[0]!.id)).toEqual(["before", "after"]);
  });

  it.each([true, false])("keeps the newest revision on a replay after a later edit (atomic: %s)", async (atomic) => {
    const { find, mutate, transact, updates } = await open();
    const steps = [{ id: "task", operation: "insert", title: "Original", mutationId: "insert-task" }];
    expect((await transact(steps, atomic)).body.result.ok).toBe(true);
    expect(await mutate({ id: "task", operation: "merge", title: "Edited" })).toBe(2);

    expect((await transact(steps, atomic)).body.result.results[0]).toMatchObject({ ok: true, deduped: true });

    expect(updates()[updates().length - 1]).toMatchObject({ records: [{ id: "task", title: "Edited" }], revisions: { task: 2 } });
    await expect(find("Original")).resolves.toEqual([]);
    await expect(find("Edited")).resolves.toEqual(["task"]);
  });

  it("repairs an update the provider missed when the request is replayed", async () => {
    const { find, transact, updateIndices } = await open();
    const steps = [{ id: "task", operation: "insert", title: "Missed", mutationId: "insert-task" }];
    updateIndices.mockRejectedValueOnce(new Error("Search provider down"));
    await transact(steps);
    await expect(find("Missed")).resolves.toEqual([]);
    await transact(steps);
    await expect(find("Missed")).resolves.toEqual(["task"]);
  });

  it.each([true, false])("does not index a different record on replay (atomic: %s)", async (atomic) => {
    const { seed, transact, updateIndices } = await open();
    await seed("unrelated");
    const step = { id: "task", operation: "insert", title: "Original", mutationId: "insert-task" };
    expect((await transact([step], atomic)).body.result.ok).toBe(true);
    updateIndices.mockClear();

    const { body } = await transact([{ ...step, id: "unrelated" }], atomic);

    expect(body.result.results[0]).toMatchObject({ ok: true, deduped: true, affectedIds: ["task"] });
    expect(updateIndices).not.toHaveBeenCalled();
  });

  it("logs a provider failure and leaves the response unchanged", async () => {
    const steps = [
      { id: "one", operation: "insert", title: "One", mutationId: "insert-one" },
      { id: "two", operation: "insert", title: "Two", mutationId: "insert-two" },
    ];
    const healthy = await open();
    const expected = await healthy.transact(steps);
    await server!.close();

    const failing = await open();
    failing.updateIndices.mockRejectedValue(new Error("Search provider down"));
    expect(await failing.transact(steps)).toEqual(expected);
    expect(expected.body.result.ok).toBe(true);
    expect(failing.updateIndices).toHaveBeenCalledTimes(2);
    const failures = failing.logger.error.mock.calls.filter(([message]) => message === "Search index update failed (non-fatal)");
    expect(failures).toHaveLength(2);
  });

  it("answers the same without a search provider", async () => {
    const steps = [{ id: "task", operation: "insert", title: "Task", mutationId: "insert-task" }];
    const expected = await (await open()).transact(steps);
    await server!.close();

    const { events, transact } = await open({ search: false });
    expect(await transact(steps)).toEqual(expected);
    expect(events).toEqual(["commit"]);
  });

  describe("without revisions", () => {
    it("uses internal revisions for search without exposing them in mutation results", async () => {
      const { mutate, transact, updateIndices, updates } = await open({ revisions: false });
      const steps = [
        { id: "kept", operation: "insert", title: "First", mutationId: "insert-kept" },
        { id: "kept", operation: "merge", title: "Second", mutationId: "merge-kept" },
      ];
      const { body } = await transact(steps);
      expect(body.result.ok).toBe(true);
      for (const result of body.result.results) expect(result).not.toHaveProperty("rev");
      expect(updates()).toHaveLength(1);
      expect(updates()[0]).toMatchObject({
        operation: "upsert", records: [{ id: "kept", title: "Second" }], revisions: { kept: 2 },
      });
      expect(updates()[0]!.records[0]).not.toHaveProperty("revision");

      await mutate({ id: "kept", operation: "delete" });
      updateIndices.mockClear();
      expect((await transact(steps)).body.result.ok).toBe(true);
      expect(updates()).toMatchObject([{ operation: "delete", records: [{ id: "kept" }], revisions: { kept: 3 } }]);
    });

    it("keeps a newer app-indexed edit when a transact update arrives late", async () => {
      const { find, index, mutate, transact, updateIndices } = await open({ revisions: false });
      let started!: () => void;
      const hasIndexUpdate = new Promise<void>((resolve) => { started = resolve; });
      let release!: () => void;
      const canIndex = new Promise<void>((resolve) => { release = resolve; });
      updateIndices.mockImplementationOnce(async (params) => {
        started();
        await canIndex;
        await index(params);
      });
      const pending = transact([{ id: "task", operation: "insert", title: "Original" }]);
      try {
        await Promise.race([hasIndexUpdate, pending.then(() => { throw new Error("Expected a search update"); })]);
        await mutate({ id: "task", operation: "merge", title: "Edited" });
        await index({
          resource, operation: "upsert", records: [{ id: "task", title: "Edited", __ns: "datafn" }], revisions: { task: 2 },
        });
      } finally {
        release();
        await pending;
      }
      await expect(find("Original")).resolves.toEqual([]);
      await expect(find("Edited")).resolves.toEqual(["task"]);
    });

    it.each([
      { newer: "edit", step: { id: "task", operation: "merge", title: "Edited" }, matches: ["task"] },
      { newer: "removal", step: { id: "task", operation: "delete" }, matches: [] },
    ])("ends at a newer single $newer when the transact update arrives late", async ({ step, matches }) => {
      const { find, holdNextUpdate, mutate, transact, updates, whileHeld } = await open({ revisions: false });
      const hold = holdNextUpdate();
      const pending = transact([{ id: "task", operation: "insert", title: "Original" }]);
      await whileHeld(pending, hold, () => mutate(step));
      expect((await pending).body.result.ok).toBe(true);

      await expect(find("Original")).resolves.toEqual([]);
      await expect(find("Edited")).resolves.toEqual(matches);
      expect(updates()[1]).not.toHaveProperty("revisions");
      for (const { records } of updates()) expect(records[0]).not.toHaveProperty("revision");
    });

    it("ends at a single edit that is committed during the repeated update", async () => {
      const { find, holdNextUpdate, mutate, transact, whileHeld } = await open({ revisions: false });
      const first = holdNextUpdate();
      const pending = transact([{ id: "task", operation: "insert", title: "Original" }]);
      let repeat!: ReturnType<typeof holdNextUpdate>;
      await whileHeld(pending, first, async () => {
        await mutate({ id: "task", operation: "merge", title: "Edited" });
        repeat = holdNextUpdate();
      });
      await whileHeld(pending, repeat, () => mutate({ id: "task", operation: "merge", title: "Newest" }));
      await pending;

      await expect(find("Edited")).resolves.toEqual([]);
      await expect(find("Newest")).resolves.toEqual(["task"]);
    });

    it("stops after a fixed number of repeated updates and logs the record", async () => {
      const { find, index, logger, mutate, transact, updateIndices, updates } = await open({ revisions: false });
      let edits = 0;
      updateIndices.mockImplementation(async (params) => {
        // Only the transact's own updates carry revisions here.
        if (params.revisions) await mutate({ id: "task", operation: "merge", title: `Edit ${++edits}` });
        await index(params);
      });
      const { body } = await transact([{ id: "task", operation: "insert", title: "Original" }]);

      expect(body.result.ok).toBe(true);
      expect(updates().filter(({ revisions }) => revisions)).toHaveLength(4);
      const reports = logger.warn.mock.calls.filter(([message]) => message === "Search index may be behind: the record kept changing");
      expect(reports).toEqual([[expect.any(String), expect.objectContaining({ resource, id: "task" })]]);
      await mutate({ id: "task", operation: "merge", title: "Settled" });
      await expect(find("Settled")).resolves.toEqual(["task"]);
    });
  });

  describe("records a delete writes through its relations", () => {
    const openWithComments = async (policy: "cascade" | "setNull") => {
      const opened = await open({ serverSchema: withComments(policy) });
      await opened.seed("task");
      for (const id of ["one", "two"]) {
        const { body } = await opened.post("mutation", {
          resource: childResource, id, operation: "insert", version: 1, record: { title: `Comment ${id}`, taskId: "task" },
        });
        expect(body.result.ok).toBe(true);
      }
      await expect(opened.find("Comment", childResource)).resolves.toEqual(["one", "two"]);
      opened.updateIndices.mockClear();
      const removeTask = async (atomic: boolean) => {
        const removal = (target: string, id: string) => ({ resource: target, id, operation: "delete", version: 1 });
        const { body } = await opened.post("transact", {
          atomic, steps: [...(policy === "cascade" ? [removal(childResource, "one")] : []), removal(resource, "task")],
        });
        expect(body.result.ok).toBe(true);
        return opened.updates().filter((update) => update.resource === childResource)
          .sort((a, b) => String(a.records[0]!.id).localeCompare(String(b.records[0]!.id)));
      };
      return { ...opened, removeTask };
    };

    it.each([true, false])("removes each child once with its parent (atomic: %s)", async (atomic) => {
      const { find, removeTask, updates } = await openWithComments("cascade");
      expect(await removeTask(atomic)).toMatchObject([
        { operation: "delete", records: [{ id: "one" }], revisions: { one: 2 } },
        { operation: "delete", records: [{ id: "two" }], revisions: { two: 2 } },
      ]);
      expect(updates()).toHaveLength(3);
      await expect(find("Comment", childResource)).resolves.toEqual([]);
      await expect(find("Seed task")).resolves.toEqual([]);
    });

    it.each([true, false])("sends each detached child once with its stored row (atomic: %s)", async (atomic) => {
      const { removeTask, updates } = await openWithComments("setNull");
      expect(await removeTask(atomic)).toMatchObject([
        { operation: "upsert", records: [{ id: "one", taskId: null }], revisions: { one: 2 } },
        { operation: "upsert", records: [{ id: "two", taskId: null }], revisions: { two: 2 } },
      ]);
      expect(updates()).toHaveLength(3);
    });
  });

  describe("when a stored write cannot raise its revision", () => {
    const openWithoutRaises = async (revisions: boolean, failRaise = (_data: Record<string, unknown>) => true) => {
      const opened = await open({ revisions });
      await opened.seed("task");
      opened.db.capabilities.transactions.supported = false;
      const update = opened.db.internal.update.bind(opened.db.internal);
      const raises = vi.spyOn(opened.db.internal, "update").mockImplementation(async (table, where, data) => {
        if (table === REVISIONS_TABLE && failRaise(data)) throw new Error("Test revision update failure");
        return update(table, where, data);
      });
      return { ...opened, raises };
    };

    it.each([
      { revisions: true, operation: "merge", title: "Edited", matches: ["task"] },
      { revisions: false, operation: "merge", title: "Edited", matches: ["task"] },
      { revisions: true, operation: "delete", title: undefined, matches: [] },
      { revisions: false, operation: "delete", title: undefined, matches: [] },
    ])("sends a stored $operation without the revision before it (revisions: $revisions)", async (
      { revisions, operation, title, matches },
    ) => {
      const { find, transact, updates } = await openWithoutRaises(revisions);
      const { body } = await transact([{ id: "task", operation, title }], false);

      expect(body.result.results).toMatchObject([{ ok: false, error: { code: "INTERNAL" } }]);
      expect(updates()).toHaveLength(1);
      expect(updates()[0]).not.toHaveProperty("revisions");
      expect(updates()[0]!.records[0]).not.toHaveProperty("revision");
      await expect(find("Seed task")).resolves.toEqual([]);
      await expect(find("Edited")).resolves.toEqual(matches);
    });

    it("ends at a newer edit when the update without a revision arrives late", async () => {
      const { find, holdNextUpdate, mutate, raises, transact, whileHeld } = await openWithoutRaises(true);
      const hold = holdNextUpdate();
      const pending = transact([{ id: "task", operation: "merge", title: "Edited" }], false);
      await whileHeld(pending, hold, async () => {
        raises.mockRestore();
        expect(await mutate({ id: "task", operation: "merge", title: "Newest" })).toBe(2);
      });
      await pending;
      await expect(find("Edited")).resolves.toEqual([]);
      await expect(find("Newest")).resolves.toEqual(["task"]);
    });

    it.each([
      { operation: "merge", title: "Newest", matches: ["task"] },
      { operation: "delete", title: undefined, matches: [] },
    ])("repairs a late revisioned update after a newer $operation cannot raise its revision", async (
      { operation, title, matches },
    ) => {
      let failRaise = false;
      const { find, holdNextUpdate, transact, updates, whileHeld } = await openWithoutRaises(true, () => failRaise);
      const hold = holdNextUpdate();
      const pending = transact([{ id: "task", operation: "merge", title: "Held" }], false);
      await whileHeld(pending, hold, async () => {
        failRaise = true;
        const { body } = await transact([{ id: "task", operation, title }], false);
        expect(body.result.results).toMatchObject([{ ok: false, error: { code: "INTERNAL" } }]);
        expect(updates()[0]).toMatchObject({ revisions: { task: 2 } });
        expect(updates()[1]).not.toHaveProperty("revisions");
        await expect(find("Newest")).resolves.toEqual(matches);
      });
      expect((await pending).body.result.results).toMatchObject([{ ok: true, rev: 2 }]);

      await expect(find("Held")).resolves.toEqual([]);
      await expect(find("Newest")).resolves.toEqual(matches);
      expect(updates()).toHaveLength(3);
      expect(updates()[2]).not.toHaveProperty("revisions");
    });

    it.each([
      { operation: "merge", title: "Newest", matches: ["task"] },
      { operation: "delete", title: undefined, matches: [] },
    ])("repairs an unrevisioned repeat arriving after a revision 3 $operation", async ({ operation, title, matches }) => {
      let failRaise = false;
      const { find, holdNextUpdate, logger, mutate, transact, updates, whileHeld } = await openWithoutRaises(
        true, () => failRaise,
      );
      const first = holdNextUpdate();
      const pending = transact([{ id: "task", operation: "merge", title: "Held" }], false);
      let repeat!: ReturnType<typeof holdNextUpdate>;
      await whileHeld(pending, first, async () => {
        failRaise = true;
        const failed = await transact([{ id: "task", operation: "merge", title: "Unrevisioned" }], false);
        expect(failed.body.result.results).toMatchObject([{ ok: false, error: { code: "INTERNAL" } }]);
        failRaise = false;
        repeat = holdNextUpdate();
      });
      await whileHeld(pending, repeat, async () => {
        expect(updates().map(({ revisions }) => revisions?.task)).toEqual([2, undefined, undefined]);
        expect(await mutate({ id: "task", operation, title })).toBe(3);
        await expect(find("Newest")).resolves.toEqual(matches);
      });
      await pending;

      await expect(find("Unrevisioned")).resolves.toEqual([]);
      await expect(find("Newest")).resolves.toEqual(matches);
      expect(updates().map(({ revisions }) => revisions?.task)).toEqual([2, undefined, undefined, 3, undefined]);
      expect(logger.warn.mock.calls.filter(([, context]) => context?.operation === "search-index-update")).toEqual([]);
    });

    it("indexes the final state after an earlier step failed to raise the same record's revision", async () => {
      const { find, index, transact, updates } = await openWithoutRaises(true, (data) => data.deleted === 1);
      const { body } = await transact([
        { id: "task", operation: "delete" },
        { id: "task", operation: "insert", title: "Restored" },
      ], false);

      expect(body.result.results).toMatchObject([{ ok: false, error: { code: "INTERNAL" } }, { ok: true, rev: 2 }]);
      expect(updates()).toHaveLength(1);
      expect(updates()[0]).not.toHaveProperty("revisions");
      await expect(find("Restored")).resolves.toEqual(["task"]);

      const probe = (revision: number) => index({
        resource, operation: "upsert", records: [{ id: "task", title: "Probe", __ns: "datafn" }],
        revisions: { task: revision },
      });
      await probe(2);
      await expect(find("Probe")).resolves.toEqual(["task"]);
      const next = await transact([{ id: "task", operation: "merge", title: "Newest" }], false);
      expect(next.body.result.results).toMatchObject([{ ok: true, rev: 3 }]);
      await probe(3);
      await expect(find("Probe")).resolves.toEqual([]);
      await expect(find("Newest")).resolves.toEqual(["task"]);
    });
  });
});

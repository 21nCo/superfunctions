/**
 * Debounced Mutations Tests (DEB-001)
 *
 * Tests for per-record-key mutation debouncing to reduce write amplification.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createDatafnClient } from "../src/client.js";
import { getJoinStoreKey, type DatafnSchema } from "@datafn/core";
import "fake-indexeddb/auto";
import { IndexedDbStorageAdapter } from "../src/adapters/indexedDbStorage.js";
import type { DatafnStorageAdapter } from "../src/storage.js";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";

describe("Debounced Mutations (DEB-001)", () => {
  let mockRemote: any;
  let client: any;
  let storage: MemoryStorageAdapter;

  const schema: DatafnSchema = {
    version: 1,
    resources: [
      {
        name: "task",
        version: 1,
        fields: [
          { name: "id", type: "id", required: true },
          { name: "title", type: "string" },
          { name: "status", type: "string" },
          { name: "priority", type: "number" },
        ],
      },
      {
        name: "label",
        version: 1,
        fields: [
          { name: "id", type: "id", required: true },
          { name: "name", type: "string" },
        ],
      },
    ],
    relations: [
      {
        from: "task",
        to: "label",
        type: "many-many",
        relation: "labels",
        inverse: "tasks",
        metadata: [{ name: "value", type: "string" }],
      },
    ],
  };

  beforeEach(async () => {
    storage = new MemoryStorageAdapter();

    mockRemote = {
      query: vi.fn().mockResolvedValue({ ok: true, result: { data: [] } }),
      mutation: vi.fn().mockResolvedValue({ ok: true, applied: [] }),
      transact: vi.fn().mockResolvedValue({ ok: true, results: [] }),
      seed: vi.fn().mockResolvedValue({ ok: true }),
      clone: vi.fn().mockResolvedValue({
        ok: true,
        tables: { task: { records: [], cursor: null } },
      }),
      pull: vi.fn().mockResolvedValue({
        ok: true,
        tables: { task: { records: [], cursor: null } },
      }),
      push: vi.fn().mockResolvedValue({ ok: true, acks: [] }),
      reconcile: vi.fn().mockResolvedValue({ ok: true }),
    };

    client = createDatafnClient({
      schema,
      storage,
      clientId: "test-client",
      sync: {
        mode: "sync",
        remoteAdapter: mockRemote,
        offlinability: true,
      },
    });

    // Initialize hydration state to ready for task resource
    await storage.setHydrationState("task", "hydrating");
    await storage.setHydrationState("task", "ready");
    await storage.setHydrationState("label", "hydrating");
    await storage.setHydrationState("label", "ready");
  });

  afterEach(async () => {
    if (client?.destroy) {
      await client.destroy();
    }
  });

  describe("Basic Debouncing", () => {
    it("should coalesce two merge mutations with same debounceKey into one changelog entry", async () => {
      // TV-DEB-001: Two rapid merges produce one changelog entry
      
      // First mutation
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:1",
        record: { title: "First" },
        debounceKey: "task:1",
        debounceMs: 100,
      });

      // Second mutation within debounce window
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:1",
        record: { status: "done" },
        debounceKey: "task:1",
        debounceMs: 100,
      });

      // Check storage immediately - both should be applied optimistically
      const record = await storage.getRecord("task", "task:1");
      expect(record).toMatchObject({
        id: "task:1",
        title: "First",
        status: "done",
      });

      // Wait for debounce to complete
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Check changelog - should have only ONE entry
      const changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(1);
      
      // The coalesced mutation should have both fields
      const entry = changelog[0];
      expect(entry.mutation.record).toMatchObject({
        title: "First",
        status: "done",
      });
    });

    it("preserves a later debounced edit after an intervening immediate write", async () => {
      const base = { resource: "task", operation: "merge", id: "task:ordered" };
      const debounce = { debounceKey: base.id, debounceMs: 10_000 };
      await client.mutate({ ...base, ...debounce, record: { title: "First" } });
      await client.mutate({ ...base, record: { title: "Second" } });
      await client.mutate({ ...base, ...debounce, record: { title: "Third" } });

      const journal = await storage.changelogList({ includeDeferred: true });
      expect(journal.map((entry) => entry.mutation.record)).toEqual([
        { title: "First" }, { title: "Second" }, { title: "Third" },
      ]);
      expect(new Set(journal.map((entry) => entry.mutationId)).size).toBe(3);
      expect(await storage.getRecord("task", base.id)).toMatchObject({ title: "Third" });
    });

    it("flushes the latest edit when coalescing already holds the pending key", async () => {
      const edit = { resource: "task", operation: "merge", id: "task:flush",
        debounceKey: "task:flush", debounceMs: 10_000 };
      await client.mutate({ ...edit, record: { title: "first" } });

      let enter!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => { enter = resolve; });
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const write = storage.withOptimisticTransaction.bind(storage);
      vi.spyOn(storage, "withOptimisticTransaction").mockImplementationOnce(async (work) => {
        enter();
        await blocked;
        return write(work);
      });

      const coalescing = client.mutate({ ...edit, record: { title: "second" } });
      await started;
      const flushing = client.flush(edit.debounceKey);
      release();
      await Promise.all([flushing, coalescing]);

      expect(await storage.changelogList()).toEqual([expect.objectContaining({
        mutation: expect.objectContaining({ record: { title: "second" } }),
      })]);
    });

    it("starts a new entry when a later edit would outlive the previous deadline", async () => {
      vi.useFakeTimers();
      try {
        const shortLived = createDatafnClient({
          schema, storage, clientId: "test-client",
          sync: { mode: "sync", offlinability: true, remoteAdapter: mockRemote, pushMaxAgeMs: 1_000 },
        });
        const edit = { resource: "task", operation: "merge", id: "task:deadline",
          debounceKey: "task:deadline", debounceMs: 600 };
        try {
          mockRemote.push.mockResolvedValue({ ok: true, result: { ok: true } });
          await shortLived.mutate({ ...edit, record: { title: "First" } });
          await vi.advanceTimersByTimeAsync(500);
          await shortLived.mutate({ ...edit, record: { title: "Second" } });
          await vi.advanceTimersByTimeAsync(599);
          expect(mockRemote.push).toHaveBeenCalledTimes(1);
          expect(mockRemote.push.mock.calls[0][0].mutations).toEqual([expect.objectContaining({ record: { title: "First" } })]);
          await vi.advanceTimersByTimeAsync(2);
          expect(mockRemote.push).toHaveBeenCalledTimes(2);
          expect(mockRemote.push.mock.calls[1][0].mutations).toEqual([expect.objectContaining({ record: { title: "Second" } })]);
        } finally {
          await shortLived.destroy();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("should coalesce relation metadata updates with same debounceKey into one changelog entry", async () => {
      await storage.upsertRecord("task", { id: "task:15", title: "Task" });
      await storage.upsertRecord("label", { id: "label:1", name: "Label" });

      await client.mutate({
        resource: "task",
        operation: "relate",
        id: "task:15",
        relations: {
          labels: [{ $ref: "label:1", value: "first" }],
        },
        debounceKey: "task:15-label:1",
        debounceMs: 100,
      });

      await client.mutate({
        resource: "task",
        operation: "relate",
        id: "task:15",
        relations: {
          labels: [{ $ref: "label:1", value: "second" }],
        },
        debounceKey: "task:15-label:1",
        debounceMs: 100,
      });

      const joinStore = getJoinStoreKey("task", "labels", "label");
      const rows = await storage.getJoinRows(joinStore, "task:15");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        to: "label:1",
        value: "second",
      });

      let changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(0);

      await new Promise((resolve) => setTimeout(resolve, 150));

      changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(1);
      expect(changelog[0].mutation.operation).toBe("relate");
      expect(changelog[0].mutation.relations.labels).toEqual([
        { $ref: "label:1", value: "second" },
      ]);
    });

    it("should update local storage immediately on each debounced call", async () => {
      // Each call should update storage optimistically
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:2",
        record: { title: "A" },
        debounceKey: "task:2",
        debounceMs: 100,
      });

      // Check storage immediately
      let record = await storage.getRecord("task", "task:2");
      expect(record?.title).toBe("A");

      // Second call
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:2",
        record: { status: "B" },
        debounceKey: "task:2",
        debounceMs: 100,
      });

      // Check storage immediately - should have both
      record = await storage.getRecord("task", "task:2");
      expect(record).toMatchObject({
        title: "A",
        status: "B",
      });
    });

    it("should emit only one mutation_applied event after debounce", async () => {
      const events: any[] = [];
      client.subscribe((event: any) => {
        if (event.type === "mutation_applied") {
          events.push(event);
        }
      });

      // Two mutations
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:3",
        record: { title: "X" },
        debounceKey: "task:3",
        debounceMs: 50,
      });

      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:3",
        record: { status: "Y" },
        debounceKey: "task:3",
        debounceMs: 50,
      });

      // No events yet
      expect(events).toHaveLength(0);

      // Wait for debounce
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Should have exactly one event
      expect(events).toHaveLength(1);
      expect(events[0].resource).toBe("task");
      expect(events[0].ids).toEqual(["task:3"]);
    });
  });

  describe("Flush Operations", () => {
    it("should flush specific debounced mutation immediately", async () => {
      // TV-DEB-001N: flush(key) forces immediate execution
      
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:4",
        record: { title: "Flush Me" },
        debounceKey: "task:4",
        debounceMs: 10000, // Very long delay
      });

      // Changelog should be empty
      let changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(0);

      // Flush immediately
      await client.flush("task:4");

      // Changelog should now have the entry
      changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(1);
      expect(changelog[0].mutation.record).toMatchObject({
        title: "Flush Me",
      });
    });

    it("should flush all pending debounced mutations", async () => {
      // Multiple debounced mutations
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:5",
        record: { title: "A" },
        debounceKey: "task:5",
        debounceMs: 10000,
      });

      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:6",
        record: { title: "B" },
        debounceKey: "task:6",
        debounceMs: 10000,
      });

      // Changelog should be empty
      let changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(0);

      // Flush all
      await client.flushAll();

      // Changelog should have both entries
      changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(2);
    });
  });

  describe("Destroy Behavior", () => {
    it("should flush all pending mutations before teardown", async () => {
      // TV-CLN-001N: Destroy flushes debounced mutations
      
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:7",
        record: { title: "Pre-Destroy" },
        debounceKey: "task:7",
        debounceMs: 10000,
      });

      // Changelog should be empty
      let changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(0);

      // Destroy client
      await client.destroy();

      // Changelog should have the entry (flushed before destroy)
      changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(1);
    });
  });

  describe("Non-Merge Operations", () => {
    it("should execute non-merge operations immediately even with debounceKey", async () => {
      // DEB-001: Only merge operations are debounced
      
      const events: any[] = [];
      client.subscribe((event: any) => {
        if (event.type === "mutation_applied") {
          events.push(event);
        }
      });

      // Insert with debounceKey should execute immediately
      await client.mutate({
        resource: "task",
        operation: "insert",
        id: "task:8",
        record: { id: "task:8", title: "Insert" },
        debounceKey: "task:8",
        debounceMs: 10000,
      });

      // Should have changelog entry and event immediately
      await new Promise((resolve) => setTimeout(resolve, 10)); // Small delay for async operations

      const changelog = await storage.changelogList({ limit: 100 });
      expect(changelog.length).toBeGreaterThan(0);
      
      // Event should be emitted
      expect(events.length).toBeGreaterThan(0);
    });

    it("should execute delete operations immediately even with debounceKey", async () => {
      // Pre-populate a record
      await storage.upsertRecord("task", { id: "task:9", title: "To Delete" });

      await client.mutate({
        resource: "task",
        operation: "delete",
        id: "task:9",
        debounceKey: "task:9",
        debounceMs: 10000,
      });

      // Should execute immediately
      await new Promise((resolve) => setTimeout(resolve, 10));

      const changelog = await storage.changelogList({ limit: 100 });
      expect(changelog.length).toBeGreaterThan(0);
      expect(changelog[0].mutation.operation).toBe("delete");
    });
  });

  describe("Multiple Keys", () => {
    it("should debounce different keys independently", async () => {
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:10",
        record: { title: "Key1" },
        debounceKey: "task:10",
        debounceMs: 100,
      });

      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:11",
        record: { title: "Key2" },
        debounceKey: "task:11",
        debounceMs: 100,
      });

      // Wait for debounce
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Should have two changelog entries (one per key)
      const changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(2);
    });
  });

  describe("Default Debounce Delay", () => {
    it("should use default 1500ms delay when debounceMs not provided", async () => {
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:12",
        record: { title: "Default Delay" },
        debounceKey: "task:12",
        // No debounceMs provided
      });

      // Check after 100ms - should not be in changelog yet
      await new Promise((resolve) => setTimeout(resolve, 100));
      let changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(0);

      // Wait for default delay
      await new Promise((resolve) => setTimeout(resolve, 1500));
      changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(1);
    }, 10000); // Increase test timeout
  });

  describe("Error Handling", () => {
    it("applies a debounced edit locally when the supplied delay is NaN", async () => {
      const id = "task:invalid-delay";
      const result = await client.mutate({
        resource: "task", operation: "merge", id, record: { title: "optimistic edit" },
        debounceKey: id, debounceMs: Number.NaN,
      });
      expect(result).toMatchObject({ ok: true, deduped: false });
      expect(await storage.getRecord("task", id)).toMatchObject({ title: "optimistic edit" });
      expect(await storage.changelogList()).toEqual([]);
      await client.flush(id);
      expect(await storage.changelogList()).toEqual([expect.objectContaining({
        mutation: expect.objectContaining({ id }), deferredUntil: undefined,
      })]);
    });

    async function setupWriteClient(adapter: "memory" | "IndexedDB", name: string) {
      const target: DatafnStorageAdapter = adapter === "memory" ? storage
        : IndexedDbStorageAdapter.create({ dbName: name, schema });
      const testClient = createDatafnClient({
        schema, storage: target, clientId: name,
        sync: { mode: "sync", offlinability: true, remoteAdapter: mockRemote },
      });
      if (adapter === "IndexedDB") {
        await target.setHydrationState("task", "hydrating");
        await target.setHydrationState("task", "ready");
      }
      return { target, testClient };
    }

    it("retains repair work when a bound memory write rejects after changing a record", async () => {
      const { target, testClient } = await setupWriteClient("memory", "test-bound-memory-refusal");
      try {
        const upsert = target.upsertRecord.bind(target);
        const id = "task:partial";
        target.upsertRecord = async (resource, row) => {
          await upsert(resource, row);
          expect(await target.changelogList()).toEqual([expect.objectContaining({ staging: true })]);
          throw new Error("test bound write rejected");
        };
        await expect(testClient.mutate({
          resource: "task", operation: "insert", id, record: { title: "partial edit" },
        })).rejects.toThrow("test bound write rejected");
        expect(await target.getRecord("task", id)).toMatchObject({ title: "partial edit" });
        expect(await target.changelogList()).toEqual([expect.objectContaining({
          mutation: expect.objectContaining({ id }), repairPending: true, staging: false,
        })]);
        expect(mockRemote.push).not.toHaveBeenCalled();
      } finally {
        await testClient.destroy();
      }
    });

    it.each(["memory", "IndexedDB"] as const)("rolls back a failed coalescing apply in %s", async (adapter) => {
      const { target, testClient: failedClient } = await setupWriteClient(adapter, "test-optimistic-outbox-rollback");
      try {
        const joinStore = getJoinStoreKey("task", "labels", "label");
        await target.upsertRecord("task", { id: "task:rollback" });
        await target.upsertRecord("label", { id: "label:one" });
        await target.upsertRecord("label", { id: "label:two" });
        const edit = { resource: "task", operation: "relate", id: "task:rollback",
          debounceKey: "task:rollback", debounceMs: 10_000 };
        await failedClient.mutate({ ...edit, relations: { labels: [{ $ref: "label:one", value: "first" }] } });
        const original = target.upsertJoinRow;
        const intercepted = vi.spyOn(target, "upsertJoinRow").mockImplementation(async function (
          this: DatafnStorageAdapter, store, row,
        ) {
          if (row.to === "label:two") throw new Error("test optimistic apply failure");
          await original.call(this, store, row);
        });
        try {
          await expect(failedClient.mutate({ ...edit, relations: { labels: [
            { $ref: "label:one", value: "second" }, { $ref: "label:two", value: "second" },
          ] } })).rejects.toThrow("test optimistic apply failure");
        } finally {
          intercepted.mockRestore();
        }

        expect(await target.getJoinRows(joinStore, edit.id)).toEqual([
          expect.objectContaining({ to: "label:one", value: "first" }),
        ]);
        await failedClient.flush(edit.debounceKey);
        expect(await target.changelogList()).toEqual([expect.objectContaining({
          mutation: expect.objectContaining({ relations: { labels: [{ $ref: "label:one", value: "first" }] } }),
        })]);
      } finally {
        await failedClient.destroy();
      }
    });

    it.each(["memory", "IndexedDB"] as const)("stages a write whose wrapper runs on the live %s adapter", async (adapter) => {
      const { target, testClient } = await setupWriteClient(adapter, "test-bound-outbox-write");
      try {
        const upsert = target.upsertRecord.bind(target);
        let liveStaging: boolean | undefined;
        target.upsertRecord = async (resource, row) => {
          await upsert(resource, row);
          liveStaging = (await target.changelogList())[0]?.staging;
        };

        const result = await testClient.mutate({
          resource: "task", operation: "insert", id: "task:bound", record: { title: "bound write" },
        });
        expect(result).toMatchObject({ ok: true });
        expect(liveStaging).toBe(true);
        expect(await target.changelogList()).toEqual([expect.objectContaining({
          mutation: expect.objectContaining({ id: "task:bound" }), staging: false,
        })]);
      } finally {
        await testClient.destroy();
      }
    });

    it("settles a staged entry when a wrapped IndexedDB write refuses the edit", async () => {
      const { target, testClient } = await setupWriteClient("IndexedDB", "test-refused-outbox-write");
      try {
        target.upsertRecord = async (resource, row) => {
          await target.getRecord(resource, row.id as string);
          throw new Error("test optimistic write refused");
        };
        await expect(testClient.mutate({
          resource: "task", operation: "insert", id: "task:refused", record: { title: "refused" },
        })).rejects.toThrow("test optimistic write refused");
        expect(await target.changelogList()).toEqual([expect.objectContaining({ staging: true, settled: true })]);
        expect(mockRemote.push).not.toHaveBeenCalled();
      } finally {
        await testClient.destroy();
      }
    });

    it.each(["memory", "IndexedDB"] as const)("requeues a locally refused mutation ID in %s", async (adapter) => {
      const { target, testClient } = await setupWriteClient(adapter, "test-retry-local-refusal");
      try {
        const debounceKey = adapter === "memory" ? "task:retry" : undefined;
        const edit = { resource: "task", operation: "insert", id: "task:retry", mutationId: "test-retry-id",
          record: { title: "new record" } };
        const localEdit = { ...edit, operation: "merge", debounceKey, debounceMs: 10_000 };
        const merge = target.mergeRecord.bind(target);
        target.mergeRecord = async (resource, id) => {
          await target.getRecord(resource, id);
          throw new Error("test optimistic write refused");
        };
        await expect(testClient.mutate(localEdit)).rejects.toThrow("test optimistic write refused");
        const [refusal] = await target.changelogList({ includeDeferred: true });
        expect(refusal).toMatchObject({ staging: true, settled: true });

        target.mergeRecord = merge;
        await testClient.mutate({ ...edit, id: "task:middle", mutationId: "test-middle-id" });
        expect(await testClient.mutate({ ...localEdit, debounceMs: 9_000 })).toMatchObject({ ok: true });
        if (debounceKey) await testClient.flush(debounceKey);
        const journal = await target.changelogList();
        expect(journal.map(({ mutationId }) => mutationId)).toEqual(["test-middle-id", "test-retry-id"]);
        expect(journal[1]).toMatchObject({ staging: false, timestampMs: refusal.timestampMs });
        expect(journal[1].settled).toBeFalsy();
        expect(journal[1].seq).toBeGreaterThan(journal[0].seq);
      } finally {
        await testClient.destroy();
      }
    });

    it("reports creation when recovery finishes a merge from a bound IndexedDB adapter", async () => {
      const { target, testClient } = await setupWriteClient("IndexedDB", "test-bound-outbox-merge");
      try {
        target.mergeRecord = target.mergeRecord.bind(target);
        const listener = vi.fn();
        testClient.subscribe(listener);
        await testClient.mutate({
          resource: "task", operation: "merge", id: "task:created", record: { title: "created" },
        });
        expect(listener).toHaveBeenCalledWith(expect.objectContaining({
          type: "mutation_applied", action: "merge", created: true,
        }));
      } finally {
        await testClient.destroy();
      }
    });

    it("should handle changelog append failures in debounced path", async () => {
      // Create a storage adapter that fails on changelogAppend
      const failingStorage = new MemoryStorageAdapter();
      await failingStorage.setHydrationState("task", "hydrating");
      await failingStorage.setHydrationState("task", "ready");
      
      const originalAppend = failingStorage.changelogAppend.bind(failingStorage);
      let appendCallCount = 0;
      failingStorage.changelogAppend = vi.fn().mockImplementation(() => {
        appendCallCount++;
        return Promise.reject(new Error("Changelog full"));
      });

      const failingClient = createDatafnClient({
        schema,
        storage: failingStorage,
        clientId: "test-client-2",
        sync: {
          mode: "sync",
          remoteAdapter: mockRemote,
          offlinability: true,
        },
      });

      const events: any[] = [];
      failingClient.subscribe((event: any) => {
        events.push(event);
      });

      // A failed journal write rejects before applying the optimistic edit.
      const result = await failingClient.mutate({
        resource: "task",
        operation: "merge",
        id: "task:13",
        record: { title: "Will Fail" },
        debounceKey: "task:13",
        debounceMs: 50,
      });

      expect(result.ok).toBe(false);

      // Observe the rejection event as well as the returned failure.
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Should have a rejection event
      const rejections = events.filter(e => e.type === "mutation_rejected");
      expect(rejections.length).toBeGreaterThan(0);
      
      // Verify the append was attempted
      expect(appendCallCount).toBeGreaterThan(0);

      await failingClient.destroy();
    });
  });

  describe("Merging Behavior", () => {
    it("should properly merge multiple field updates", async () => {
      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:14",
        record: { title: "Original", priority: 1 },
        debounceKey: "task:14",
        debounceMs: 100,
      });

      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:14",
        record: { status: "inProgress" },
        debounceKey: "task:14",
        debounceMs: 100,
      });

      await client.mutate({
        resource: "task",
        operation: "merge",
        id: "task:14",
        record: { priority: 2 },
        debounceKey: "task:14",
        debounceMs: 100,
      });

      // Wait for debounce
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Check final state
      const record = await storage.getRecord("task", "task:14");
      expect(record).toMatchObject({
        id: "task:14",
        title: "Original",
        status: "inProgress",
        priority: 2, // Updated
      });

      // Changelog should have one entry with all fields
      const changelog = await storage.changelogList({ limit: 100 });
      expect(changelog).toHaveLength(1);
    });
  });
});

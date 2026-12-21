import { describe, expect, it, vi } from "vitest";
import { EventBus } from "../../events/bus.js";
import { MemoryStorageAdapter } from "../../adapters/memoryStorage.js";
import { SyncEngine } from "../engine.js";

const schema: any = {
  resources: [
    {
      name: "goal",
      version: 1,
      idPrefix: "goal:",
      fields: [
        { name: "id", type: "string", required: true },
        { name: "label", type: "string", required: false },
        { name: "type", type: "string", required: true },
        { name: "status", type: "string", required: true },
        { name: "parentId", type: "string", required: false },
        { name: "parentPath", type: "string", required: false },
        { name: "sortOrder", type: "number", required: false },
      ],
    },
    {
      name: "combination",
      version: 1,
      idPrefix: "combination:",
      fields: [
        { name: "id", type: "string", required: true },
        { name: "label", type: "string", required: false },
        { name: "type", type: "string", required: true },
        { name: "items", type: "array", required: true, default: [] },
      ],
    },
  ],
  relations: [
    {
      from: "goal",
      to: "goal",
      type: "htree",
      relation: "children",
      inverse: "parent",
      fkField: "parentId",
      pathField: "parentPath",
    },
  ],
};

describe("SyncEngine push", () => {
  describe("offline retry age", () => {
    const now = Date.parse("2027-01-10T00:00:00Z");
    const maxAge = 1_000;
    const oldId = "goal:old";
    const freshId = "goal:fresh";
    const clientId = "test-client";
    const retrySchema: ConstructorParameters<typeof SyncEngine>[4] = {
      ...schema,
      relations: [{
        from: "goal", to: "combination", type: "many-many", relation: "combinations", inverse: "goals",
      }],
    };
    const cutoffRefusal = (mutationId: string) => ({
      mutationId, code: "CONFLICT", retryable: false,
      message: "Legacy mutation receipt is beyond the attribution cutoff (legacy-receipt-cutoff)",
    });

    async function setup(
      config: ConstructorParameters<typeof SyncEngine>[5] = {},
      testSchema = retrySchema,
    ) {
      const storage = new MemoryStorageAdapter(["goal", "combination"]);
      const push = vi.fn().mockResolvedValue({ ok: true, result: { ok: true } });
      const query = vi.fn();
      const engine = new SyncEngine(storage, { push, query } as any, new EventBus(), clientId, testSchema, {
        pushMaxAgeMs: maxAge, pushMaxRetries: 1, pushRetryBackoff: { baseDelayMs: 20, jitterMs: 0 }, ...config,
      });
      vi.spyOn(engine, "pullNow").mockResolvedValue();
      const enqueue = async (id: string, age: number, mutationId: string, resource = "goal", sent = age > 0) => {
        const record = { id, label: "optimistic edit" };
        await storage.upsertRecord(resource, record);
        await storage.changelogAppend({
          clientId, mutationId, timestampMs: now - age, ...(sent && { sentAt: now - age }),
          mutation: { clientId, resource, version: 1, operation: "merge", id, record },
        });
      };
      return { storage, push, query, engine, enqueue };
    }

    it.each(["during backoff", "after sending"] as const)("retains a mutation that expires %s", async (stage) => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, query, engine, enqueue } = await setup();
        await enqueue(oldId, maxAge - 10, "test-expired");
        push.mockImplementationOnce(async () => {
          if (stage === "after sending") {
            await new Promise((resolve) => setTimeout(resolve, 15));
          }
          throw new Error("lost acknowledgement");
        });
        const processing = engine.processPush();
        await vi.runAllTimersAsync();
        await processing;
        expect(push).toHaveBeenCalledTimes(1);
        expect(query).not.toHaveBeenCalled();
        expect(await storage.getRecord("goal", oldId)).toMatchObject({ label: "optimistic edit" });
        expect(await storage.changelogList()).toEqual([expect.objectContaining({ repairPending: true })]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves the queue idle after a whole-request failure with more batches waiting", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup({ pushMaxRetries: 0, pushBatchSize: 1 });
        await enqueue(oldId, 0, "test-first-batch");
        await enqueue(freshId, 0, "test-next-batch");
        push.mockRejectedValue(new Error("network unavailable"));
        await engine.processPush();
        await vi.advanceTimersByTimeAsync(maxAge - 1);
        expect(push).toHaveBeenCalledTimes(1);
        expect(await storage.changelogList()).toHaveLength(2);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("holds a dependent edit behind an expired write and sends an independent edit", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup();
        await enqueue(oldId, maxAge, "test-expired");
        await enqueue(oldId, 0, "test-dependent");
        await enqueue(freshId, 0, "test-independent");
        await engine.processPush();
        expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          mutations: [expect.objectContaining({ mutationId: "test-independent" })],
        }));
        expect((await storage.changelogList()).map(({ mutationId }) => mutationId)).toEqual([
          "test-expired", "test-dependent",
        ]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("wakes an idle outbox at expiry after transport retries are exhausted", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup({ pushMaxRetries: 0 });
        await enqueue(oldId, 0, "test-idle");
        push.mockRejectedValueOnce(new Error("offline"));
        await engine.processPush();
        await vi.advanceTimersByTimeAsync(maxAge - 1);
        expect(await storage.changelogList()).toEqual([expect.not.objectContaining({ repairPending: true })]);
        await vi.advanceTimersByTimeAsync(1);
        expect(push).toHaveBeenCalledTimes(1);
        expect(await storage.changelogList()).toEqual([expect.objectContaining({ repairPending: true })]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps dependent writes behind a skipped same-record edit", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup();
        await enqueue(oldId, 0, "test-selected");
        await storage.changelogAppend({
          clientId, mutationId: "test-link", timestampMs: now,
          mutation: { resource: "goal", id: oldId, version: 1, operation: "relate",
            relations: { combinations: ["combination:related"] } },
        });
        await storage.changelogAppend({
          clientId, mutationId: "test-unlink", timestampMs: now,
          mutation: { resource: "combination", id: "combination:related", version: 1, operation: "unrelate",
            relations: { goals: [oldId] } },
        });
        await engine.processPush();
        expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          mutations: [expect.objectContaining({ mutationId: "test-selected" })],
        }));
        await vi.runAllTimersAsync();
        expect(push.mock.calls.slice(1).map(([request]) => request.mutations.map(({ mutationId }: { mutationId: string }) =>
          mutationId))).toEqual([["test-link"], ["test-unlink"]]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("preserves an unrelated edit after an expired mutation with relation effects", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup();
        await storage.changelogAppend({
          clientId, mutationId: "test-expired-link", timestampMs: now - maxAge,
          mutation: { resource: "goal", id: oldId, version: 1, operation: "relate",
            relations: { combinations: ["combination:related"] } },
        });
        await enqueue(freshId, 0, "test-independent");
        await engine.processPush();
        expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          mutations: [expect.objectContaining({ mutationId: "test-independent" })],
        }));
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(["staged", "expired"] as const)("blocks a restricted target delete behind a %s unlink", async (state) => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup({}, {
          ...retrySchema,
          relations: [{ ...retrySchema.relations![0], onDelete: { to: "restrict" } }],
        });
        const linkedId = "combination:linked";
        await storage.changelogAppend({
          clientId, mutationId: "test-unlink", staging: state === "staged",
          timestampMs: state === "expired" ? now - maxAge : now,
          mutation: { resource: "goal", id: oldId, operation: "unrelate", version: 1,
            relations: { combinations: [linkedId] } },
        });
        await storage.changelogAppend({
          clientId, mutationId: "test-dependent-delete", timestampMs: now,
          mutation: { resource: "combination", id: linkedId, operation: "delete", version: 1 },
        });
        await enqueue("combination:independent", 0, "test-independent", "combination");
        await engine.processPush();
        expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          mutations: [expect.objectContaining({ mutationId: "test-independent" })],
        }));
        expect(await storage.changelogList()).toContainEqual(expect.objectContaining({ mutationId: "test-dependent-delete" }));
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("serializes two parent writes to the same child's foreign key", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine } = await setup({}, {
          ...retrySchema, relations: [{ ...retrySchema.relations![0], type: "one-many" }],
        });
        for (const id of [oldId, freshId]) {
          await storage.changelogAppend({
            clientId, mutationId: `test-parent-${id}`, timestampMs: now,
            mutation: { resource: "goal", id, version: 1, operation: "relate",
              relations: { combinations: ["combination:shared-child"] } },
          });
        }
        await engine.processPush();
        expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          mutations: [expect.objectContaining({ id: oldId })],
        }));
        await vi.advanceTimersByTimeAsync(5);
        expect(push.mock.calls[1]?.[0].mutations).toEqual([expect.objectContaining({ id: freshId })]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("serializes older edits when relation ordering excludes their replacing delete", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup();
        await enqueue(oldId, 0, "test-first-edit");
        await enqueue(oldId, 0, "test-second-edit");
        await storage.changelogAppend({
          clientId, mutationId: "test-inverse-link", timestampMs: now,
          mutation: { resource: "combination", id: "combination:label", version: 1,
            operation: "relate", relations: { goals: [oldId] } },
        });
        await storage.deleteRecord("goal", oldId);
        await storage.changelogAppend({
          clientId, mutationId: "test-replacing-delete", timestampMs: now,
          mutation: { resource: "goal", id: oldId, version: 1, operation: "delete" },
        });
        await engine.processPush();
        expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          mutations: [expect.objectContaining({ mutationId: "test-first-edit" })],
        }));
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not treat an ID in relation metadata as a repair dependency", async () => {
      vi.useFakeTimers({ now });
      try {
        const repairId = "combination:repair";
        const { storage, push, engine, enqueue } = await setup({}, {
          ...retrySchema, relations: [{ ...retrySchema.relations![0], metadata: [{ name: "note", type: "string" }] }],
        });
        await enqueue(repairId, maxAge, "test-expired", "combination");
        await storage.changelogAppend({
          clientId, mutationId: "test-link", timestampMs: now,
          mutation: { resource: "goal", id: freshId, version: 1, operation: "relate",
            relations: { combinations: [{ $ref: "combination:live", note: repairId }] } },
        });
        await engine.processPush();
        expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          mutations: [expect.objectContaining({ mutationId: "test-link" })],
        }));
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps stopped sync paused when a context switch is rolled back", async () => {
      vi.useFakeTimers({ now });
      try {
        const { push, engine, enqueue } = await setup();
        await enqueue(oldId, 0, "test-paused");
        engine.stop();
        engine.suspendOutbox()();
        await vi.runAllTimersAsync();
        expect(push).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("honors a stop during a context switch that later rolls back", async () => {
      vi.useFakeTimers({ now });
      try {
        const { push, engine, enqueue } = await setup();
        await enqueue(oldId, 0, "test-stop-during-switch");
        const resume = engine.suspendOutbox();
        engine.stop();
        resume();
        await vi.advanceTimersByTimeAsync(5);
        expect(push).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("wakes for an abandoned staged write and retains it for repair", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine } = await setup();
        await storage.changelogAppend({
          clientId, mutationId: "test-abandoned-stage", timestampMs: now, staging: true,
          mutation: { resource: "goal", id: oldId, version: 1, operation: "merge", record: { label: "staged" } },
        });
        await engine.processPush();
        expect(await storage.changelogList()).toEqual([expect.objectContaining({ staging: true })]);
        await vi.advanceTimersByTimeAsync(maxAge);
        expect(push).not.toHaveBeenCalled();
        expect(await storage.changelogList()).toEqual([expect.objectContaining({ staging: false, repairPending: true })]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("orders several omitted edits after a definitive delete rejection", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup();
        await enqueue(oldId, 0, "test-edit-one");
        await enqueue(oldId, 0, "test-edit-two");
        await storage.deleteRecord("goal", oldId);
        await storage.changelogAppend({
          clientId, mutationId: "test-rejected-delete", timestampMs: now,
          mutation: { resource: "goal", id: oldId, version: 1, operation: "delete" },
        });
        push.mockResolvedValueOnce({ ok: false, result: { ok: false, errors: [
          { mutationId: "test-rejected-delete", code: "RELATION_RESTRICTED", retryable: false },
        ] } });
        await engine.processPush();
        await vi.advanceTimersByTimeAsync(30);
        expect(push.mock.calls.map(([payload]) => payload.mutations.map(({ mutationId }: { mutationId: string }) => mutationId))).toEqual([
          ["test-rejected-delete"], ["test-edit-one"], ["test-edit-two"],
        ]);
        expect(await storage.changelogList()).toEqual([]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not settle a new mutation at a sequence reused after a peer clears storage", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, query, engine, enqueue } = await setup();
        let complete!: (response: unknown) => void;
        push.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
        await enqueue(oldId, 0, "test-before-clear");
        const sending = engine.processPush();
        await vi.advanceTimersByTimeAsync(0);
        const peer = new SyncEngine(storage, { push, query } as any, new EventBus(), clientId, retrySchema);
        await peer.clearLocalStorage();
        await enqueue(freshId, 0, "test-after-clear");
        complete({ ok: true, result: { ok: true } });
        await sending;
        expect(await storage.changelogList()).toEqual([
          expect.objectContaining({ seq: 1, mutationId: "test-after-clear" }),
        ]);
        engine.stop();
        peer.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("expires a separate queued edit while a network attempt is stalled", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup();
        let complete!: (result: unknown) => void;
        push.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
        await enqueue(oldId, 0, "test-stalled");
        const sending = engine.processPush();
        await vi.advanceTimersByTimeAsync(0);
        await enqueue(freshId, 0, "test-unrelated", "goal", true);
        engine.schedulePush();
        await vi.advanceTimersByTimeAsync(maxAge);

        expect(await storage.changelogList()).toEqual([
          expect.objectContaining({ mutationId: "test-stalled", repairPending: true }),
          expect.objectContaining({ mutationId: "test-unrelated", repairPending: true }),
        ]);
        complete({ ok: true, result: { ok: true } });
        await sending;
        expect(await storage.changelogList()).toEqual([
          expect.objectContaining({ mutationId: "test-unrelated", repairPending: true }),
        ]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps omitted writes behind a cutoff-refused delete as repair work", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup();
        await enqueue(oldId, 0, "test-merge");
        await storage.deleteRecord("goal", oldId);
        await storage.changelogAppend({
          clientId, mutationId: "test-delete", timestampMs: now,
          mutation: { resource: "goal", version: 1, operation: "delete", id: oldId },
        });
        push.mockResolvedValueOnce({ ok: false, result: { ok: false, errors: [cutoffRefusal("test-delete")] } });
        await engine.processPush();
        await engine.processPush();

        expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          mutations: [expect.objectContaining({ mutationId: "test-delete" })],
        }));
        expect(await storage.changelogList()).toEqual([
          expect.objectContaining({ mutationId: "test-merge", repairPending: true }),
          expect.objectContaining({ mutationId: "test-delete", repairPending: true }),
        ]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("expires an edit staged offline before the configured network interval", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup({ pushInterval: 10 * maxAge });
        await engine.processPush();
        engine["onOffline"]();
        await enqueue(oldId, 0, "test-offline", "goal", true);
        engine.schedulePush();
        await vi.advanceTimersByTimeAsync(maxAge);
        expect(push).not.toHaveBeenCalled();
        expect(await storage.changelogList()).toEqual([expect.objectContaining({ repairPending: true })]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("retains cutoff refusals and skips later applied writes after restart", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, query, engine, enqueue } = await setup();
        await enqueue(oldId, 0, "test-cutoff");
        await enqueue(freshId, 0, "test-applied");
        push.mockResolvedValueOnce({ ok: false, result: {
          ok: false, applied: ["test-applied"], errors: [cutoffRefusal("test-cutoff")],
        } });
        await engine.processPush();
        engine.stop();

        const restarted = new SyncEngine(storage, { push, query } as any, new EventBus(), clientId,
          retrySchema, { pushMaxAgeMs: maxAge });
        await restarted.processPush();

        expect(push).toHaveBeenCalledTimes(1);
        expect(query).not.toHaveBeenCalled();
        expect(await storage.changelogList()).toEqual([
          expect.objectContaining({ mutationId: "test-cutoff", repairPending: true }),
        ]);
        restarted.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("backs off a retryable edit without blocking scalar edits to independent related records", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup({ pushBatchSize: 2 });
        await enqueue(oldId, 0, "test-refused");
        await enqueue(freshId, 0, "test-retryable");
        await enqueue(freshId, 0, "test-same-record");
        await enqueue("goal:independent", 0, "test-independent");
        await enqueue("combination:independent", 0, "test-related", "combination");
        push.mockResolvedValueOnce({ ok: false, result: { ok: false, errors: [
          cutoffRefusal("test-refused"),
          { mutationId: "test-retryable", code: "INTERNAL", retryable: true },
        ] } });

        await engine.processPush();
        await vi.advanceTimersByTimeAsync(1);
        expect(push.mock.calls[1]?.[0].mutations).toEqual([
          expect.objectContaining({ mutationId: "test-independent" }),
          expect.objectContaining({ mutationId: "test-related" }),
        ]);
        await vi.advanceTimersByTimeAsync(30);
        expect(push.mock.calls[2]?.[0].mutations).toEqual([
          expect.objectContaining({ mutationId: "test-retryable" }),
        ]);
        expect(push.mock.calls[3]?.[0].mutations).toEqual([
          expect.objectContaining({ mutationId: "test-same-record" }),
        ]);
        expect(await storage.changelogList()).toEqual([
          expect.objectContaining({ mutationId: "test-refused", repairPending: true }),
        ]);
        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the old storage open until an in-flight refusal is journaled", async () => {
      vi.useFakeTimers({ now });
      try {
        const { storage, push, engine, enqueue } = await setup();
        const close = vi.spyOn(storage, "close");
        await enqueue(oldId, 0, "test-refused");
        let respond!: (value: unknown) => void;
        push.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
        const pushing = engine.processPush();
        await vi.advanceTimersByTimeAsync(0);
        engine.stop();
        await engine.closeStorage();
        expect(close).not.toHaveBeenCalled();

        respond({ ok: false, result: { ok: false, errors: [cutoffRefusal("test-refused")] } });
        await pushing;
        expect(await storage.changelogList()).toEqual([expect.objectContaining({ repairPending: true })]);
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("pushes contiguous changelog batches with their original client id", async () => {
    vi.useFakeTimers();
    try {
      const storage = new MemoryStorageAdapter(["goal"]);
      await storage.changelogAppend({
        clientId: "client:old",
        mutationId: "mut:old",
        timestampMs: Date.now(),
        mutation: {
          resource: "goal",
          version: 1,
          operation: "insert",
          id: "goal:old",
          record: {
            id: "goal:old",
            type: "INDEFINITE",
            status: "NOT_STARTED",
          },
          clientId: "client:old",
          mutationId: "mut:old",
        },
      });
      await storage.changelogAppend({
        clientId: "client:new",
        mutationId: "mut:new",
        timestampMs: Date.now() + 1,
        mutation: {
          resource: "goal",
          version: 1,
          operation: "insert",
          id: "goal:new",
          record: {
            id: "goal:new",
            type: "INDEFINITE",
            status: "NOT_STARTED",
          },
          clientId: "client:new",
          mutationId: "mut:new",
        },
      });

      const push = vi.fn().mockResolvedValue({
        ok: true,
        result: {
          ok: true,
          applied: ["mut"],
          cursor: "1",
          cursorBefore: "0",
        },
      });
      const remote: any = {
        push,
        pull: vi.fn(),
        clone: vi.fn(),
        query: vi.fn(),
        mutation: vi.fn(),
        transact: vi.fn(),
        seed: vi.fn(),
        reconcile: vi.fn(),
      };

      const engine = new SyncEngine(
        storage,
        remote,
        new EventBus(),
        "client:new",
        schema,
        { pushMaxRetries: 0 },
      );

      await engine.processPush();

      expect(push).toHaveBeenCalledTimes(1);
      expect(push.mock.calls[0][0].clientId).toBe("client:old");
      expect(push.mock.calls[0][0].mutations).toHaveLength(1);
      expect(push.mock.calls[0][0].mutations[0].mutationId).toBe("mut:old");
      expect(
        (await storage.changelogList()).map((entry) => entry.mutationId),
      ).toEqual(["mut:new"]);

      await engine.processPush();

      expect(push).toHaveBeenCalledTimes(2);
      expect(push.mock.calls[1][0].clientId).toBe("client:new");
      expect(push.mock.calls[1][0].mutations).toHaveLength(1);
      expect(push.mock.calls[1][0].mutations[0].mutationId).toBe("mut:new");
      expect(await storage.changelogList()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reruns push when requested while a push is in flight", async () => {
    vi.useFakeTimers();
    try {
      const storage = new MemoryStorageAdapter(["goal"]);
      await storage.changelogAppend({
        clientId: "client:1",
        mutationId: "mut:1",
        timestampMs: Date.now(),
        mutation: {
          resource: "goal",
          version: 1,
          operation: "insert",
          id: "goal:1",
          record: {
            id: "goal:1",
            type: "INDEFINITE",
            status: "NOT_STARTED",
          },
          clientId: "client:1",
          mutationId: "mut:1",
        },
      });

      let resolveFirstPush:
        | ((value: {
            ok: boolean;
            result: {
              ok: boolean;
              applied: string[];
              cursor: string;
              cursorBefore: string;
            };
          }) => void)
        | undefined;
      const push = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirstPush = resolve as typeof resolveFirstPush;
            }),
        )
        .mockResolvedValue({
          ok: true,
          result: {
            ok: true,
            applied: ["mut:2"],
            cursor: "2",
            cursorBefore: "1",
          },
        });
      const remote: any = {
        push,
        pull: vi.fn(),
        clone: vi.fn(),
        query: vi.fn(),
        mutation: vi.fn(),
        transact: vi.fn(),
        seed: vi.fn(),
        reconcile: vi.fn(),
      };

      const engine = new SyncEngine(
        storage,
        remote,
        new EventBus(),
        "client:1",
        schema,
        { pushMaxRetries: 0 },
      );

      const firstRun = engine.processPush();
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));

      await storage.changelogAppend({
        clientId: "client:1",
        mutationId: "mut:2",
        timestampMs: Date.now() + 1,
        mutation: {
          resource: "goal",
          version: 1,
          operation: "insert",
          id: "goal:2",
          record: {
            id: "goal:2",
            type: "INDEFINITE",
            status: "NOT_STARTED",
          },
          clientId: "client:1",
          mutationId: "mut:2",
        },
      });

      await engine.processPush();
      resolveFirstPush?.({
        ok: true,
        result: {
          ok: true,
          applied: ["mut:1"],
          cursor: "1",
          cursorBefore: "0",
        },
      });
      await firstRun;
      await vi.runOnlyPendingTimersAsync();

      expect(push).toHaveBeenCalledTimes(2);
      expect(push.mock.calls[1][0].mutations).toHaveLength(1);
      expect(push.mock.calls[1][0].mutations[0].mutationId).toBe("mut:2");
      expect(await storage.changelogList()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("acks terminal failed push mutations and later applied mutations", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:terminal",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "unrelate",
        id: "goal:1",
        relations: { children: ["goal:missing"] },
        clientId: "client:1",
        mutationId: "mut:terminal",
      },
    });
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:applied",
      timestampMs: Date.now() + 1,
      mutation: {
        resource: "goal",
        version: 1,
        operation: "insert",
        id: "goal:applied",
        record: {
          id: "goal:applied",
          type: "INDEFINITE",
          status: "NOT_STARTED",
        },
        clientId: "client:1",
        mutationId: "mut:applied",
      },
    });

    const push = vi.fn().mockResolvedValue({
      ok: false,
      error: {
        code: "DFQL_INVALID",
        message: "Invalid relation target",
        details: { path: "relations.children" },
      },
      result: {
        ok: false,
        applied: ["mut:applied"],
        errors: [
          {
            mutationId: "mut:terminal",
            code: "DFQL_INVALID",
            message: "Invalid relation target",
            path: "relations.children",
            retryable: false,
          },
        ],
        cursor: "2",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };

    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(1);
    expect(await storage.changelogList()).toEqual([]);
  });

  it("resends compacted writes when the replacing delete is rejected", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:merge",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "merge",
        id: "goal:missing",
        record: { label: "recoverable write" },
        clientId: "client:1",
      },
    });
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:delete",
      timestampMs: Date.now() + 1,
      mutation: {
        resource: "goal",
        version: 1,
        operation: "delete",
        id: "goal:missing",
        clientId: "client:1",
      },
    });

    const failedDelete = {
      ok: false,
      error: {
        code: "RELATION_RESTRICTED",
        message: "Delete restricted",
      },
      result: {
        ok: false,
        applied: [] as string[],
        errors: [{
          mutationId: "mut:delete",
          code: "RELATION_RESTRICTED",
          message: "Delete restricted",
          path: "operation",
          retryable: false,
        }],
        cursor: "0",
        cursorBefore: "0",
      },
    };
    const push = vi.fn()
      .mockResolvedValueOnce(failedDelete)
      .mockResolvedValueOnce({
        ...failedDelete,
        result: {
          ...failedDelete.result,
          applied: ["mut:merge"],
        },
      });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };
    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.calls[0][0].mutations.map((item: any) => item.mutationId))
      .toEqual(["mut:delete"]);
    expect(push.mock.calls[1][0].mutations.map((item: any) => item.mutationId))
      .toEqual(["mut:merge", "mut:delete"]);
    expect(await storage.changelogList()).toEqual([]);
  });

  it("preserves an applied post-delete insert when the compacted delete fails", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    const mutations = [
      {
        resource: "goal", version: 1, operation: "merge",
        id: "goal:recreated", record: { label: "stale prefix" },
        clientId: "client:1", mutationId: "mut:prefix-merge",
      },
      {
        resource: "goal", version: 1, operation: "delete",
        id: "goal:recreated", clientId: "client:1",
        mutationId: "mut:missing-delete",
      },
      {
        resource: "goal", version: 1, operation: "insert",
        id: "goal:recreated",
        record: {
          label: "recreated",
          type: "INDEFINITE",
          status: "NOT_STARTED",
        },
        clientId: "client:1", mutationId: "mut:recreate-insert",
      },
    ];
    for (const [index, mutation] of mutations.entries()) {
      await storage.changelogAppend({
        clientId: "client:1",
        mutationId: mutation.mutationId,
        timestampMs: Date.now() + index,
        mutation,
      });
    }
    const push = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "NOT_FOUND", message: "Delete target missing" },
      result: {
        ok: false,
        applied: ["mut:recreate-insert"],
        errors: [{
          mutationId: "mut:missing-delete",
          code: "NOT_FOUND",
          message: "Delete target missing",
          path: "mutations[mut:missing-delete]",
          retryable: false,
        }],
        cursor: "1",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(), clone: vi.fn(), query: vi.fn(), mutation: vi.fn(),
      transact: vi.fn(), seed: vi.fn(), reconcile: vi.fn(),
    };
    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0].mutations.map((item: any) => item.mutationId))
      .toEqual(["mut:missing-delete", "mut:recreate-insert"]);
    expect(await storage.changelogList()).toEqual([]);
  });

  it("does not replay a compacted write after its replacing delete applied", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    for (const [seq, mutation] of [
      [1, {
        resource: "goal",
        version: 1,
        operation: "merge",
        id: "goal:deleted",
        record: { label: "must stay deleted" },
        clientId: "client:1",
        mutationId: "mut:merge-deleted",
      }],
      [2, {
        resource: "goal",
        version: 1,
        operation: "delete",
        id: "goal:deleted",
        clientId: "client:1",
        mutationId: "mut:delete-applied",
      }],
      [3, {
        resource: "goal",
        version: 1,
        operation: "insert",
        id: "goal:unrelated",
        record: { type: "INDEFINITE", status: "NOT_STARTED" },
        clientId: "client:1",
        mutationId: "mut:unrelated-terminal",
      }],
    ] as const) {
      await storage.changelogAppend({
        clientId: "client:1",
        mutationId: mutation.mutationId,
        timestampMs: Date.now() + seq - 1,
        mutation,
      });
    }
    const push = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "DFQL_INVALID", message: "Unrelated failure" },
      result: {
        ok: false,
        applied: ["mut:delete-applied"],
        errors: [{
          mutationId: "mut:unrelated-terminal",
          code: "DFQL_INVALID",
          message: "Unrelated failure",
          path: "mutations[mut:unrelated-terminal]",
          retryable: false,
        }],
        cursor: "1",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };
    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0].mutations.map((item: any) => item.mutationId))
      .toEqual(["mut:delete-applied", "mut:unrelated-terminal"]);
    expect(await storage.changelogList()).toEqual([]);
  });

  it("does not replay a write when any of multiple replacing deletes applied", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    const mutations = [
      {
        resource: "goal", version: 1, operation: "merge",
        id: "goal:x", record: { label: "must stay deleted" },
        clientId: "client:1", mutationId: "mut:merge-x",
      },
      {
        resource: "goal", version: 1, operation: "delete",
        id: "goal:x", clientId: "client:1", mutationId: "mut:delete-x-1",
      },
      {
        resource: "goal", version: 1, operation: "delete",
        id: "goal:x", clientId: "client:1", mutationId: "mut:delete-x-2",
      },
      {
        resource: "goal", version: 1, operation: "merge",
        id: "goal:y", record: { label: "retry independently" },
        clientId: "client:1", mutationId: "mut:merge-y",
      },
      {
        resource: "goal", version: 1, operation: "delete",
        id: "goal:y", clientId: "client:1", mutationId: "mut:delete-y",
      },
    ];
    for (const [index, mutation] of mutations.entries()) {
      await storage.changelogAppend({
        clientId: "client:1",
        mutationId: mutation.mutationId,
        timestampMs: Date.now() + index,
        mutation,
      });
    }
    const failedResult = {
      ok: false,
      error: { code: "MUTATION_FAILED", message: "Retryable deletes" },
      result: {
        ok: false,
        applied: ["mut:delete-x-1"],
        errors: [
          {
            mutationId: "mut:delete-x-2", code: "MUTATION_FAILED",
            message: "Retry delete x", path: "mutations[mut:delete-x-2]",
            retryable: true,
          },
          {
            mutationId: "mut:delete-y", code: "MUTATION_FAILED",
            message: "Retry delete y", path: "mutations[mut:delete-y]",
            retryable: false,
          },
        ],
        cursor: "1",
        cursorBefore: "0",
      },
    };
    const push = vi.fn()
      .mockResolvedValueOnce(failedResult)
      .mockResolvedValueOnce(failedResult);
    const remote: any = {
      push,
      pull: vi.fn(), clone: vi.fn(), query: vi.fn(), mutation: vi.fn(),
      transact: vi.fn(), seed: vi.fn(), reconcile: vi.fn(),
    };
    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.calls[0][0].mutations.map((item: any) => item.mutationId))
      .toEqual(["mut:delete-x-1", "mut:delete-x-2", "mut:delete-y"]);
    expect(push.mock.calls[1][0].mutations.map((item: any) => item.mutationId))
      .toEqual([
        "mut:delete-x-1",
        "mut:delete-x-2",
        "mut:merge-y",
        "mut:delete-y",
      ]);
    expect(push.mock.calls[1][0].mutations.map((item: any) => item.mutationId))
      .not.toContain("mut:merge-x");
  });

  it("keeps retryable failed push mutations queued", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:retryable",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "insert",
        id: "goal:retryable",
        record: {
          id: "goal:retryable",
          type: "INDEFINITE",
          status: "NOT_STARTED",
        },
        clientId: "client:1",
        mutationId: "mut:retryable",
      },
    });

    const push = vi.fn().mockResolvedValue({
      ok: false,
      error: {
        code: "MUTATION_FAILED",
        message: "Mutation failed",
        details: { path: "mutations[mut:retryable]" },
      },
      result: {
        ok: false,
        applied: [],
        errors: [
          {
            mutationId: "mut:retryable",
            code: "MUTATION_FAILED",
            message: "Mutation failed",
            path: "mutations[mut:retryable]",
            retryable: true,
          },
        ],
        cursor: "0",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };

    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(1);

    expect(
      (await storage.changelogList()).map((entry) => entry.mutationId),
    ).toEqual(["mut:retryable"]);
  });

  it("acks only the contiguous terminal and applied prefix before a retryable failure", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:terminal",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "unrelate",
        id: "goal:1",
        relations: { children: ["goal:missing"] },
        clientId: "client:1",
        mutationId: "mut:terminal",
      },
    });
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:applied-before-retryable",
      timestampMs: Date.now() + 1,
      mutation: {
        resource: "goal",
        version: 1,
        operation: "insert",
        id: "goal:applied-before-retryable",
        record: {
          id: "goal:applied-before-retryable",
          type: "INDEFINITE",
          status: "NOT_STARTED",
        },
        clientId: "client:1",
        mutationId: "mut:applied-before-retryable",
      },
    });
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:retryable",
      timestampMs: Date.now() + 2,
      mutation: {
        resource: "goal",
        version: 1,
        operation: "insert",
        id: "goal:retryable",
        record: {
          id: "goal:retryable",
          type: "INDEFINITE",
          status: "NOT_STARTED",
        },
        clientId: "client:1",
        mutationId: "mut:retryable",
      },
    });
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:applied-after-retryable",
      timestampMs: Date.now() + 3,
      mutation: {
        resource: "goal",
        version: 1,
        operation: "insert",
        id: "goal:applied-after-retryable",
        record: {
          id: "goal:applied-after-retryable",
          type: "INDEFINITE",
          status: "NOT_STARTED",
        },
        clientId: "client:1",
        mutationId: "mut:applied-after-retryable",
      },
    });

    const push = vi.fn().mockResolvedValue({
      ok: false,
      error: {
        code: "MUTATION_FAILED",
        message: "Mutation failed",
        details: { path: "mutations[mut:retryable]" },
      },
      result: {
        ok: false,
        applied: [
          "mut:applied-before-retryable",
          "mut:applied-after-retryable",
        ],
        errors: [
          {
            mutationId: "mut:terminal",
            code: "DFQL_INVALID",
            message: "Invalid relation target",
            path: "relations.children",
            retryable: false,
          },
          {
            mutationId: "mut:retryable",
            code: "MUTATION_FAILED",
            message: "Mutation failed",
            path: "mutations[mut:retryable]",
            retryable: true,
          },
        ],
        cursor: "4",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };

    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(
      (await storage.changelogList()).map((entry) => entry.mutationId),
    ).toEqual(["mut:retryable", "mut:applied-after-retryable"]);
  });

  it("drops stale record mutations when the local record is deleted before push", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:merge",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "merge",
        id: "goal:deleted-before-push",
        record: {
          id: "goal:deleted-before-push",
          label: "stale",
        },
        clientId: "client:1",
        mutationId: "mut:merge",
      },
    });
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:delete",
      timestampMs: Date.now() + 1,
      mutation: {
        resource: "goal",
        version: 1,
        operation: "delete",
        id: "goal:deleted-before-push",
        clientId: "client:1",
        mutationId: "mut:delete",
      },
    });

    const push = vi.fn().mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        applied: ["mut:delete"],
        cursor: "1",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };

    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0].mutations).toEqual([
      expect.objectContaining({
        operation: "delete",
        id: "goal:deleted-before-push",
        mutationId: "mut:delete",
      }),
    ]);
    expect(await storage.changelogList()).toEqual([]);
  });

  it("resends and acks a compacted mutation before a retryable delete failure", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:stale-merge",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "merge",
        id: "goal:deleted-before-push",
        record: { label: "stale" },
        clientId: "client:1",
        mutationId: "mut:stale-merge",
      },
    });
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:retry-delete",
      timestampMs: Date.now() + 1,
      mutation: {
        resource: "goal",
        version: 1,
        operation: "delete",
        id: "goal:deleted-before-push",
        clientId: "client:1",
        mutationId: "mut:retry-delete",
      },
    });

    const firstFailure = {
      ok: true,
      error: { code: "MUTATION_FAILED", message: "retry", details: {} },
      result: {
        ok: false,
        applied: [],
        errors: [{
          mutationId: "mut:retry-delete",
          code: "MUTATION_FAILED",
          message: "retry",
          path: "mutations[mut:retry-delete]",
          retryable: true,
        }],
        cursor: "0",
        cursorBefore: "0",
      },
    };
    const push = vi.fn()
      .mockResolvedValueOnce(firstFailure)
      .mockResolvedValueOnce({
        ...firstFailure,
        result: {
          ...firstFailure.result,
          applied: ["mut:stale-merge"],
        },
      });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };
    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mutations: [expect.objectContaining({ mutationId: "mut:retry-delete" })],
    }));
    expect(await storage.changelogList()).toEqual([
      expect.objectContaining({ mutationId: "mut:stale-merge", repairPending: true }),
      expect.objectContaining({ mutationId: "mut:retry-delete", repairPending: true }),
    ]);
  });

  it("sanitizes stale changelog record fields against the current schema before push", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:1",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "insert",
        id: "goal:1",
        record: {
          id: "goal:1",
          label: "old",
          type: "INDEFINITE",
          status: "NOT_STARTED",
          parent: 0,
          parentId: "goal:parent",
          parentPath: "goal:root",
        },
        clientId: "client:1",
        mutationId: "mut:1",
      },
    });

    const push = vi.fn().mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        applied: ["mut:1"],
        cursor: "1",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };

    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(1);
    const payload = push.mock.calls[0][0];
    expect(payload.mutations[0].record.parent).toBeUndefined();
    expect(payload.mutations[0].record.parentId).toBe("goal:parent");
    expect(payload.mutations[0].record.parentPath).toBe("goal:root");
    expect(await storage.changelogList()).toEqual([]);
  });

  it("preserves a legacy FK when the preferred relation alias is empty", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:legacy-fk",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "insert",
        id: "goal:legacy-fk",
        record: {
          id: "goal:legacy-fk",
          type: "INDEFINITE",
          status: "NOT_STARTED",
          legacyParentId: "goal:parent",
        },
        clientId: "client:1",
        mutationId: "mut:legacy-fk",
      },
    });
    const push = vi.fn().mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        applied: ["mut:legacy-fk"],
        cursor: "1",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };
    const legacyAliasSchema = {
      ...schema,
      relations: [{
        ...schema.relations[0],
        fkField: "",
        foreignKey: "legacyParentId",
      }],
    };
    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      legacyAliasSchema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push.mock.calls[0][0].mutations[0].record.legacyParentId)
      .toBe("goal:parent");
  });

  it("sanitizes stale relation metadata against the current schema before push", async () => {
    const storage = new MemoryStorageAdapter(["goal"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:1",
      timestampMs: Date.now(),
      mutation: {
        resource: "goal",
        version: 1,
        operation: "relate",
        id: "goal:1",
        relations: {
          children: [{ $ref: "goal:child", sortOrder: 0 }],
        },
        clientId: "client:1",
        mutationId: "mut:1",
      },
    });

    const push = vi.fn().mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        applied: ["mut:1"],
        cursor: "1",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };

    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(1);
    const payload = push.mock.calls[0][0];
    expect(payload.mutations[0].relations.children).toEqual([
      { $ref: "goal:child" },
    ]);
    expect(await storage.changelogList()).toEqual([]);
  });

  it("applies schema defaults to stale insert records before push", async () => {
    const storage = new MemoryStorageAdapter(["combination"]);
    await storage.changelogAppend({
      clientId: "client:1",
      mutationId: "mut:1",
      timestampMs: Date.now(),
      mutation: {
        resource: "combination",
        version: 1,
        operation: "insert",
        id: "combination:1",
        record: {
          id: "combination:1",
          label: "space",
          type: "NOTEBOOK",
        },
        clientId: "client:1",
        mutationId: "mut:1",
      },
    });

    const push = vi.fn().mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        applied: ["mut:1"],
        cursor: "1",
        cursorBefore: "0",
      },
    });
    const remote: any = {
      push,
      pull: vi.fn(),
      clone: vi.fn(),
      query: vi.fn(),
      mutation: vi.fn(),
      transact: vi.fn(),
      seed: vi.fn(),
      reconcile: vi.fn(),
    };

    const engine = new SyncEngine(
      storage,
      remote,
      new EventBus(),
      "client:1",
      schema,
      { pushMaxRetries: 0 },
    );

    await engine.processPush();

    expect(push).toHaveBeenCalledTimes(1);
    const payload = push.mock.calls[0][0];
    expect(payload.mutations[0].record.items).toEqual([]);
    expect(await storage.changelogList()).toEqual([]);
  });
});

it("serializes reserved resource names as own pull cursor keys", async () => {
  const names = ["constructor", "prototype", "__proto__"];
  const engine = new SyncEngine(new MemoryStorageAdapter(), {} as any, new EventBus(), "reader", {resources: names.map(name => ({name, version: 1, fields: []}))});
  const cursors = JSON.parse(JSON.stringify(await (engine as any).buildPullCursors()));
  for (const name of names) {
    expect(Object.prototype.hasOwnProperty.call(cursors, name)).toBe(true);
    expect(cursors[name]).toBe("0");
  }
});

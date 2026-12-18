/**
 * The guide's in-transaction fence call ("Writes after the decision"):
 * `takeCommitEventFence` accepts the TransactionAdapter that
 * `Adapter.transaction` hands its callback. This file sits under `src`, so the
 * package typecheck compiles the call as well as running it.
 */
import { describe, expect, it } from "vitest";
import { wrapWithRowLevelNamespace } from "@superfunctions/db";
import { memoryAdapter } from "@superfunctions/db/adapters";
import {
  commitEventNamespaceKey,
  ensureCommitEventTables,
  takeCommitEventFence,
} from "../index.js";
import { COMMIT_EVENT_FENCE_TABLE } from "../execution/commit-events.js";

describe("takeCommitEventFence in an adapter transaction", () => {
  it("takes the fence on the transaction adapter, as the guide documents", async () => {
    const namespace = "tenant-a";
    const namespacedDb = wrapWithRowLevelNamespace(memoryAdapter(), { enabled: true, columnName: "__ns", mandatory: true });
    await ensureCommitEventTables(namespacedDb, namespace);
    const fenceId = commitEventNamespaceKey(namespace);
    const [before] = await namespacedDb.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: fenceId }]);

    await namespacedDb.transaction(async (tx) => {
      await takeCommitEventFence(tx, namespace);
      await tx.create({ model: "attachment", data: { id: "attachment-1", objectId: "object-1" }, namespace });
    });

    const [after] = await namespacedDb.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: fenceId }]);
    expect(after).toBeDefined();
    expect((after as { token: string }).token).not.toBe((before as { token: string }).token);
  });
});

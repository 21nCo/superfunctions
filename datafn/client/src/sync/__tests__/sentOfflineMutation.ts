import type { DatafnSchema } from "@datafn/core";
import { handleOfflineMutation } from "../../offline/mutate.js";
import type { DatafnStorageAdapter } from "../../storage.js";

/**
 * Queues an offline edit as one that already left the client at its own timestamp, so a test can
 * age it past the retry limit. An edit that was never sent has no age limit.
 */
export async function sentOfflineMutation(
  storage: DatafnStorageAdapter, schema: DatafnSchema, mutation: Record<string, unknown>, timestampMs: number,
) {
  const result = await handleOfflineMutation(storage, schema, mutation, timestampMs);
  const entries = await storage.changelogList({ includeDeferred: true });
  await storage.changelogUpdate!(entries
    .filter((entry) => entry.mutationId === mutation.mutationId && entry.sentAt === null)
    .map(({ seq }) => ({ seq, sentAt: timestampMs })));
  return result;
}

/** Marks every queued edit that was never sent as sent at its own timestamp, so a test can age it. */
export async function markSent(storage: DatafnStorageAdapter) {
  const entries = await storage.changelogList({ includeDeferred: true });
  await storage.changelogUpdate!(entries
    .filter((entry) => typeof entry.sentAt !== "number")
    .map(({ seq, timestampMs }) => ({ seq, sentAt: timestampMs })));
}

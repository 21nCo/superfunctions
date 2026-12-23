import type { DatafnChangelogEntry } from "../storage.js";

export const DEFAULT_PUSH_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/**
 * An edit queued by an older client, with no record of whether it was ever sent, that is already past
 * the retry age. Resending it could apply twice (the server may have dropped its receipt) and dropping
 * it could lose it, so it waits for the app to resend or discard it.
 */
export function needsReview(entry: DatafnChangelogEntry, now: number, maxAgeMs: number): boolean {
  return entry.sentAt === undefined && !entry.settled && !entry.repairPending && !entry.staging &&
    Number.isFinite(entry.timestampMs) && entry.timestampMs + maxAgeMs <= now;
}

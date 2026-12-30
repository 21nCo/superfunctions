import type { BatchIngestReceipt, StoredEvent, Watch } from "./types.js";

/**
 * How `@watchfn/core/bug-reports` gives its events their IDs, so storage itself refuses a
 * second copy. A registered symbol, because the runtime and that entry are separate builds.
 */
export const INGEST_IDENTIFIED = Symbol.for("@watchfn/core/ingest-identified");
export const FIND_IDENTIFIED = Symbol.for("@watchfn/core/find-identified");

/** The built-in storage's original query function. SQLite and the runtime are separate entries. */
export const STORAGE_ID_QUERY = Symbol.for("@watchfn/core/storage-id-query");

/** `ingestBatch`, where `ids[index]` replaces the generated ID of `events[index]`. */
export type IngestIdentified = (events: unknown[], ids: ReadonlyArray<string | undefined>) => Promise<BatchIngestReceipt>;
export type FindIdentified = (id: string, type: string, attribute: [string, string]) => Promise<StoredEvent | undefined>;

export function identifiedEvents(watch: Watch) {
  const { [INGEST_IDENTIFIED]: ingest, [FIND_IDENTIFIED]: find } = watch as Watch & {
    [INGEST_IDENTIFIED]?: IngestIdentified;
    [FIND_IDENTIFIED]?: FindIdentified;
  };
  return typeof ingest === "function" && typeof find === "function" ? { ingest, find } : undefined;
}

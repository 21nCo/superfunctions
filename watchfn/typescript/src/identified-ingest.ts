import type { BatchIngestReceipt, Watch } from "./types.js";

/**
 * How `@watchfn/core/bug-reports` gives its events their IDs, so storage itself refuses a
 * second copy. A registered symbol, because the runtime and that entry are separate builds.
 */
export const INGEST_IDENTIFIED = Symbol.for("@watchfn/core/ingest-identified");

/** `ingestBatch`, where `ids[index]` replaces the generated ID of `events[index]`. */
export type IngestIdentified = (events: unknown[], ids: ReadonlyArray<string | undefined>) => Promise<BatchIngestReceipt>;

export function identifiedIngest(watch: Watch): IngestIdentified | undefined {
  const ingest = (watch as { [INGEST_IDENTIFIED]?: unknown })[INGEST_IDENTIFIED];
  return typeof ingest === "function" ? (ingest as IngestIdentified) : undefined;
}

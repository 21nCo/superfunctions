import type { SearchDocument } from "@searchfn/adapter-contracts";
import { normalizeWriteVersion } from "@searchfn/adapter-contracts";

/**
 * Versioned writes for engines that declare `versionedWrites` (OpenSearch).
 *
 * The write version is stored on the document itself, in `REVISION_FIELD`, and compared inside a
 * scripted bulk update, which the engine applies atomically per document. Engine `_version`
 * numbers are not used: indexes written before versioning, unversioned writes and
 * `_delete_by_query` all advance them, which would make a later, newer write look stale.
 *
 * - A versioned write applies only when no version is held or its version is higher; otherwise it
 *   is a no-op (`result: "noop"`), which is a success.
 * - An unversioned write replaces the document as before and keeps the version held.
 * - A versioned remove replaces the document with a tombstone that holds only the version and
 *   `DELETED_FIELD`; searches drop tombstones with a post filter. Tombstones last until `clear`.
 * - An unversioned remove deletes the document (and any tombstone) as before.
 */
export const REVISION_FIELD = "__searchfn_revision";
export const DELETED_FIELD = "__searchfn_deleted";

/** Mappings for the versioning fields, so they are never analyzed as text. */
export const VERSIONED_MAPPING_PROPERTIES = {
  [REVISION_FIELD]: { type: "long" },
  [DELETED_FIELD]: { type: "boolean" },
} as const;

/** Post filter that drops remove tombstones from search hits. */
export const EXCLUDE_TOMBSTONES = { bool: { must_not: [{ term: { [DELETED_FIELD]: true } }] } } as const;

/**
 * Painless: is `params.version` (null for an unversioned write) allowed to replace what is stored?
 * `ctx._source` is empty for an id the index does not hold (scripted upsert).
 */
const HELD_AND_NEWER = [
  `def held = ctx._source['${REVISION_FIELD}'];`,
  "def next = params.version;",
  "boolean stale = next != null && held != null && ((Number) next).longValue() <= ((Number) held).longValue();",
].join(" ");

/** Painless: replace the source with `params.doc`, keeping the newest version known. */
export const UPSERT_SCRIPT = [
  HELD_AND_NEWER,
  "if (stale) { ctx.op = 'noop'; } else {",
  "ctx._source.clear(); ctx._source.putAll(params.doc);",
  `def kept = next != null ? next : held; if (kept != null) { ctx._source['${REVISION_FIELD}'] = kept; }`,
  "}",
].join(" ");

/** Painless: replace the source with a tombstone at `params.version`. */
export const TOMBSTONE_SCRIPT = [
  HELD_AND_NEWER,
  "if (stale) { ctx.op = 'noop'; } else {",
  `ctx._source.clear(); ctx._source['${REVISION_FIELD}'] = next; ctx._source['${DELETED_FIELD}'] = true;`,
  "}",
].join(" ");

/** Concurrent updates of one document retry instead of failing the item. */
const RETRY_ON_CONFLICT = 5;

function scriptedUpsert(indexName: string, id: string, source: string, params: Record<string, unknown>): string[] {
  return [
    JSON.stringify({ update: { _index: indexName, _id: id, retry_on_conflict: RETRY_ON_CONFLICT } }),
    JSON.stringify({ scripted_upsert: true, upsert: {}, script: { lang: "painless", source, params } }),
  ];
}

/** Bulk lines that index `document` under the versioning rules above. */
export function versionedIndexLines(indexName: string, document: SearchDocument): string[] {
  return scriptedUpsert(indexName, String(document.id), UPSERT_SCRIPT, {
    doc: { ...document.fields, ...(document.metadata ?? {}) },
    version: normalizeWriteVersion(document.version) ?? null,
  });
}

/** Bulk lines that leave a tombstone for `id` at `version`. */
export function tombstoneLines(indexName: string, id: string | number, version: number): string[] {
  return scriptedUpsert(indexName, String(id), TOMBSTONE_SCRIPT, { version });
}

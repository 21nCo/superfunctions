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
 * - A remove replaces the document with a tombstone that holds only the version and
 *   `DELETED_FIELD`; searches drop tombstones with a post filter. Tombstones last until `clear`.
 *   A versioned remove applies under the same rule as a versioned write. A remove without a version
 *   keeps the version held; when none is held it deletes the document, as before.
 * - Caller fields and metadata never set the two bookkeeping fields.
 */
export const REVISION_FIELD = "__searchfn_revision";
export const DELETED_FIELD = "__searchfn_deleted";

/**
 * Mappings for the bookkeeping fields. The scripts read the revision from `_source`, so it is not
 * indexed and wildcard searches cannot match it.
 */
export const VERSIONED_MAPPING_PROPERTIES = {
  [REVISION_FIELD]: { type: "long", index: false, doc_values: false },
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

/**
 * Painless: replace the source with a tombstone at the newest version known. With no version
 * either way, delete the document, or do nothing for an id the index does not hold (`create`).
 */
export const TOMBSTONE_SCRIPT = [
  HELD_AND_NEWER,
  "if (stale) { ctx.op = 'noop'; }",
  "else if (next == null && held == null) { ctx.op = ctx.op == 'create' ? 'noop' : 'delete'; }",
  "else {",
  "def kept = next != null ? next : held;",
  `ctx._source.clear(); ctx._source['${REVISION_FIELD}'] = kept; ctx._source['${DELETED_FIELD}'] = true;`,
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
  const doc: Record<string, unknown> = { ...document.fields, ...(document.metadata ?? {}) };
  delete doc[REVISION_FIELD];
  delete doc[DELETED_FIELD];
  return scriptedUpsert(indexName, String(document.id), UPSERT_SCRIPT, {
    doc,
    version: normalizeWriteVersion(document.version) ?? null,
  });
}

/** Bulk lines that remove `id` under the versioning rules above (`version` undefined when unversioned). */
export function versionedRemoveLines(indexName: string, id: string | number, version: number | undefined): string[] {
  return scriptedUpsert(indexName, String(id), TOMBSTONE_SCRIPT, { version: version ?? null });
}

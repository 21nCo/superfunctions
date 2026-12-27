/**
 * DataFn Envelope Utilities
 */

import { err, ok, type DatafnEnvelope } from "./errors.js";
import { DISALLOWED_KEYS, isPlainObject } from "./protocol.js";
import { DATAFN_REVISION_FIELD, readRowRevision } from "./revisions.js";

/**
 * Unwraps a DatafnEnvelope, returning the result for ok:true
 * or throwing the exact error object for ok:false.
 *
 * This provides deterministic error handling for envelope-returning functions.
 *
 * @param env - The envelope to unwrap
 * @returns The result value for success envelopes
 * @throws The exact DatafnError object for failure envelopes
 */
export function unwrapEnvelope<T>(env: DatafnEnvelope<T>): T {
  if (env.ok) {
    return env.result;
  }
  // Throw the exact error object (code/message/details.path match)
  throw env.error;
}

/**
 * DATA-87: the versioned sync envelope for a record the caller may read only
 * in part. It is opt-in: no DataFn server sends it yet, and the rows of
 * today's clone, pull and push responses keep their shape.
 */
export const DATAFN_PARTIAL_RECORD_VERSION = "1" as const;

export const DATAFN_PARTIAL_RECORD_VERSIONS = [
  DATAFN_PARTIAL_RECORD_VERSION,
] as const;

export type DatafnPartialRecordVersion =
  (typeof DATAFN_PARTIAL_RECORD_VERSIONS)[number];

interface DatafnSyncRecordBase {
  resource: string;
  id: string;
  /**
   * The record's revision the values were read at, or null when it is unknown.
   * On a partial record it orders updates; it does not certify a complete row,
   * so never store it as the row's `$rev`.
   */
  rev: number | null;
  /** Field values without `id` and `$rev`. `null` is a value, not a removal. */
  fields: Record<string, unknown>;
}

/** The record's complete row: a field it does not list does not exist. */
export interface DatafnFullRecord extends DatafnSyncRecordBase {
  kind: "full";
}

/** Some of the record's fields. A field in neither list is unchanged. */
export interface DatafnPartialRecord extends DatafnSyncRecordBase {
  kind: "partial";
  /** Fields the caller could see before and no longer may: clear them. */
  removed: string[];
}

export type DatafnSyncRecord = DatafnFullRecord | DatafnPartialRecord;

/** A sync record as it travels, with its envelope version. */
export type DatafnRecordEnvelope = DatafnSyncRecord & {
  partialRecordVersion: DatafnPartialRecordVersion;
};

/**
 * The newest partial-record version both sides know, from the list the other
 * side offers, or undefined when there is none (also for a malformed list).
 */
export function negotiatePartialRecordVersion(
  offered: unknown,
): DatafnPartialRecordVersion | undefined {
  if (!Array.isArray(offered)) return undefined;
  return [...DATAFN_PARTIAL_RECORD_VERSIONS]
    .reverse()
    .find((version) => offered.includes(version));
}

const ENVELOPE_KEYS = ["partialRecordVersion", "kind", "resource", "id", "rev", "fields"];

function invalidRecord(message: string, path: string): DatafnEnvelope<never> {
  return err("DFQL_INVALID", `Invalid record envelope: ${message}`, { path });
}

function isNonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** `id` and `$rev` travel only as envelope metadata, never as fields. */
function isFieldName(value: unknown): value is string {
  return isNonBlank(value) && value !== "id" &&
    value !== DATAFN_REVISION_FIELD && !DISALLOWED_KEYS.has(value);
}

function readFields(value: unknown): DatafnEnvelope<Record<string, unknown>> {
  if (!isPlainObject(value)) return invalidRecord("fields must be an object", "fields");
  for (const [name, fieldValue] of Object.entries(value)) {
    if (!isFieldName(name)) return invalidRecord("field name is not allowed", `fields.${name}`);
    // JSON drops undefined, which would turn the field into an omitted one.
    if (fieldValue === undefined) {
      return invalidRecord("field value must not be undefined", `fields.${name}`);
    }
  }
  return ok({ ...value });
}

function readRemoved(
  value: unknown,
  fields: Record<string, unknown>,
): DatafnEnvelope<string[]> {
  if (!Array.isArray(value)) return invalidRecord("removed must be an array", "removed");
  const removed = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const name: unknown = value[i];
    if (!isFieldName(name)) return invalidRecord("field name is not allowed", `removed[${i}]`);
    if (removed.has(name) || Object.prototype.hasOwnProperty.call(fields, name)) {
      return invalidRecord("field is listed twice", `removed[${i}]`);
    }
    removed.add(name);
  }
  return ok([...removed]);
}

/**
 * Checks a received record envelope and returns its record. Everything it does
 * not know fails: another or a missing version, a missing or unknown property,
 * a plain row. A failure returns no part of the record, so decode every
 * envelope of a response before applying the first one.
 */
export function decodeRecordEnvelope(value: unknown): DatafnEnvelope<DatafnSyncRecord> {
  if (!isPlainObject(value)) return invalidRecord("expected an object", "$");
  // Own properties only, on an object without a prototype.
  const input: Record<string, unknown> = Object.assign(Object.create(null), value);

  // The version comes first: another version may have any other shape.
  const version = input.partialRecordVersion;
  if (typeof version !== "string") {
    return invalidRecord("partialRecordVersion must be a string", "partialRecordVersion");
  }
  if (!(DATAFN_PARTIAL_RECORD_VERSIONS as readonly string[]).includes(version)) {
    return err(
      "DATAFN_UNSUPPORTED_PROTOCOL_VERSION",
      `Unsupported DataFn partial-record version: ${version}`,
      { path: "partialRecordVersion" },
    );
  }

  const { kind, resource, id, rev } = input;
  if (kind !== "full" && kind !== "partial") {
    return invalidRecord("kind must be full or partial", "kind");
  }
  for (const key of Object.keys(input)) {
    if (!ENVELOPE_KEYS.includes(key) && !(kind === "partial" && key === "removed")) {
      return invalidRecord("unknown property", key);
    }
  }
  if (!isNonBlank(resource)) return invalidRecord("resource must be a non-empty string", "resource");
  if (!isNonBlank(id)) return invalidRecord("id must be a non-empty string", "id");
  if (rev !== null && readRowRevision({ [DATAFN_REVISION_FIELD]: rev }) === undefined) {
    return invalidRecord("rev must be a revision or null", "rev");
  }
  const fields = readFields(input.fields);
  if (!fields.ok) return fields;

  const base = { resource, id, rev: rev as number | null, fields: fields.result };
  if (kind === "full") return ok({ kind, ...base });
  const removed = readRemoved(input.removed, fields.result);
  if (!removed.ok) return removed;
  return ok({ kind, ...base, removed: removed.result });
}

/**
 * Wraps a record for a caller that negotiated `version`. It applies the checks
 * of {@link decodeRecordEnvelope}, so a sender cannot emit what a receiver of
 * the same version refuses.
 */
export function encodeRecordEnvelope(
  record: DatafnSyncRecord,
  version: DatafnPartialRecordVersion = DATAFN_PARTIAL_RECORD_VERSION,
): DatafnEnvelope<DatafnRecordEnvelope> {
  const checked = decodeRecordEnvelope({ ...record, partialRecordVersion: version });
  if (!checked.ok) return checked;
  return ok({ partialRecordVersion: version, ...checked.result });
}

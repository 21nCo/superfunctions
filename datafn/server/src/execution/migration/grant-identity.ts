import { randomUUID } from "node:crypto";
import type { Adapter, RawSqlValue, RowLevelNamespaceConfig, WhereClause } from "@superfunctions/db";
import {
  isGrantIdentityPart,
  isGrantPrincipalId,
  type QualifiedGrantRecipient,
} from "../auth/principal-resolver.js";
import { GLOBAL_PERMISSIONS_TABLE, normalizeShareLevel } from "./spv2.js";

export const ADD_GRANT_IDENTITY_SQL =
  `ALTER TABLE "${GLOBAL_PERMISSIONS_TABLE}" ADD COLUMN "grant_identity" text`;
export const ADD_GRANT_INCARNATION_SQL =
  `ALTER TABLE "${GLOBAL_PERMISSIONS_TABLE}" ADD COLUMN "grant_incarnation" text`;

export type QualifiedRecordGrantIdentity = Readonly<{
  recipient: QualifiedGrantRecipient;
  scope: Readonly<{ resourceNs: string; resourceType: string; resourceId: string }>;
}>;

export type LegacyGrantClassification =
  | { status: "unclassified" }
  | { status: "quarantined" }
  | { status: "qualified"; identity: QualifiedRecordGrantIdentity };

const SNAPSHOT_FIELDS = [
  "id", "resourceType", "resourceNs", "resourceId", "principalId", "level",
  "grantKind", "sourceRef", "grantedBy", "grantedAt", "revokedAt", "grantIncarnation",
] as const;
const CLASSIFICATION_VERSION = 3;
const LEGACY_CLASSIFICATION_PREFIX = "legacy-classification:";
const SQL_PROJECTION_ALIASES = ["__locator", "__snapshot", "__key", "__exact"];
const MAX_SAFE_TIMESTAMP = BigInt(Number.MAX_SAFE_INTEGER);
const hasOwnProperty = Object.prototype.hasOwnProperty;

type GrantRow = Readonly<Record<string, unknown>>;

interface GrantStorageOptions {
  /** Match the adapter's effective policy. Defaults to the __ns discriminator. */
  rowLevelNamespace?: false | RowLevelNamespaceConfig;
  /** The adapter field that stores the region, or false for stores without one. */
  regionField: false | "resourceRegion" | "resource_region";
}

export interface ReadLegacyGrantClassificationOptions extends GrantStorageOptions {
  /** Wrapped projections cannot establish the stored discriminator. */
  wrappedRow?: boolean;
}

export interface ReadStoredLegacyGrantClassificationOptions extends GrantStorageOptions {
  /** Server-selected namespace partition, or resource namespace when disabled. */
  namespace: string;
  /** Physical SQL column if the adapter maps the discriminator to another name. */
  storagePartitionColumn?: string;
}

const OPTIONAL_MIGRATION_FIELDS = new Set<string>(["grantIdentity", "grantIncarnation"]);
const SQLITE_STORAGE_TYPES = new Set<string>(["null", "integer", "real", "text", "blob"]);

type SqliteStorageFingerprintEntry = readonly [field: string, type: string, value: string | null];
type SqliteStorageFingerprint = readonly [
  dialect: "sqlite",
  encoding: SqliteTextEncoding,
  entries: readonly SqliteStorageFingerprintEntry[],
];

function partitionColumn(policy: GrantStorageOptions["rowLevelNamespace"]): string | null {
  if (policy === false || policy?.enabled === false) return null;
  const column = policy?.columnName?.trim() ?? "__ns";
  if (
    !column || /[?\0]/.test(column) || SNAPSHOT_FIELDS.some((field) => field === column) ||
    column === "grantIdentity" || isRegionField(column) ||
    SQL_PROJECTION_ALIASES.includes(column.toLowerCase())
  ) throw new TypeError("Invalid grant migration partition column");
  return column;
}

/** Incarnations assigned by the sweep identify legacy rows, not new issuances. */
export function isLegacyGrantIncarnation(value: unknown): boolean {
  return value == null || (typeof value === "string" && value.startsWith(LEGACY_CLASSIFICATION_PREFIX));
}

function isRegionField(value: unknown): value is GrantStorageOptions["regionField"] {
  return value === false || value === "resourceRegion" || value === "resource_region";
}

function storedRegion(row: GrantRow, field: GrantStorageOptions["regionField"]) {
  if (field === false) return false;
  if (!hasOwnProperty.call(row, field) || row[field] === undefined) return null;
  return { field, value: row[field] };
}

function isMalformedPartition(value: unknown): boolean {
  return value !== undefined && !isGrantIdentityPart(value);
}

function grantSnapshot(
  row: GrantRow,
  storagePartition: unknown,
  region: Exclude<ReturnType<typeof storedRegion>, null>,
): GrantRow | null {
  if (!SNAPSHOT_FIELDS.every((field) =>
    field === "grantIncarnation" || (hasOwnProperty.call(row, field) && row[field] !== undefined)
  )) return null;
  return {
    ...Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, row[field] ?? null])),
    ...(region && { resourceRegion: region.value }),
    storagePartition,
  };
}

function timestampIdentity(value: unknown): string | null | { invalid: string; value?: string } {
  if (value === null) return null;
  if (
    typeof value === "bigint" ||
    (typeof value === "number" && Number.isInteger(value)) ||
    (typeof value === "string" && /^-?(0|[1-9]\d*)$/.test(value))
  ) {
    const integer = BigInt(value);
    const decimal = integer.toString();
    return integer >= -MAX_SAFE_TIMESTAMP && integer <= MAX_SAFE_TIMESTAMP
      ? decimal
      : { invalid: "out-of-range", value: decimal };
  }
  // Keep malformed values distinct from valid timestamps, including null.
  return {
    invalid: typeof value,
    value: typeof value === "string" || typeof value === "number" ? String(value) : undefined,
  };
}

function recordScope(row: GrantRow): QualifiedRecordGrantIdentity["scope"] | null {
  const { resourceNs, resourceType, resourceId } = row;
  if (
    row.grantKind !== "record" || row.sourceRef != null || row.revokedAt != null ||
    typeof timestampIdentity(row.grantedAt) !== "string" ||
    !isGrantIdentityPart(row.id) ||
    !isGrantPrincipalId(row.principalId) || !normalizeShareLevel(row.level) ||
    !isGrantIdentityPart(resourceNs) || !isGrantIdentityPart(resourceType) ||
    typeof resourceId !== "string" || resourceId.trim().length === 0 || resourceId === "*"
  ) return null;
  return { resourceNs, resourceType, resourceId };
}

/** Values a marker cannot record exactly, such as nested or boxed objects. No SQL
 * column stores them, and a grant that holds one is never qualified. */
function isOpaqueValue(value: unknown): boolean {
  return typeof value === "function" || typeof value === "symbol" ||
    (typeof value === "object" && value !== null && !(value instanceof Uint8Array));
}

/** JSON form of a stored value that keeps types JSON would merge apart. */
function encodeStoredValue(value: unknown): unknown {
  if (isOpaqueValue(value)) return { opaque: typeof value };
  if (typeof value === "bigint") return { bigint: value.toString() };
  if (typeof value === "number" && !Number.isFinite(value)) return { number: String(value) };
  if (value instanceof Uint8Array) return { bytes: Array.from(value) };
  return value;
}

function serializeClassification(
  snapshot: GrantRow,
  recipientNs: string | null,
  storageFingerprint?: SqliteStorageFingerprint,
): string {
  const normalizedSnapshot = {
    ...Object.fromEntries(Object.entries(snapshot).map(([field, value]) => [field, encodeStoredValue(value)])),
    grantedAt: timestampIdentity(snapshot.grantedAt),
    revokedAt: timestampIdentity(snapshot.revokedAt),
  };
  const payload = storageFingerprint === undefined
    ? [CLASSIFICATION_VERSION, normalizedSnapshot, recipientNs]
    : [CLASSIFICATION_VERSION, normalizedSnapshot, recipientNs, storageFingerprint];
  return JSON.stringify(payload);
}

function storageFingerprintFields(
  column: string | null,
  regionField: GrantStorageOptions["regionField"],
): readonly string[] {
  return [
    ...SNAPSHOT_FIELDS,
    ...(regionField ? ["resourceRegion"] : []),
    ...(column ? ["storagePartition"] : []),
  ];
}

function isSqliteStorageFingerprint(
  value: unknown,
  expectedFields: readonly string[],
): value is SqliteStorageFingerprint {
  if (!Array.isArray(value) || value.length !== 3) return false;
  const [dialect, encoding, entries] = value;
  if (dialect !== "sqlite") return false;
  if (encoding !== "UTF-8" && encoding !== "UTF-16le" && encoding !== "UTF-16be") return false;
  if (!Array.isArray(entries) || entries.length !== expectedFields.length) return false;
  return entries.every((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 3) return false;
    const [field, type, rawValue] = entry;
    if (field !== expectedFields[index] || typeof type !== "string" || !SQLITE_STORAGE_TYPES.has(type)) {
      return false;
    }
    return type === "null" ? rawValue === null : typeof rawValue === "string";
  });
}

/** Detect text that malformed stored bytes can also decode to: U+FFFD, unpaired
 * surrogates and, in a UTF-16 database, any surrogate pair. SQLite's UTF-16
 * decoder joins a high surrogate to the next unit without checking that unit. */
function hasLossyUnicode(value: string, encoding: SqliteTextEncoding): boolean {
  if (encoding !== "UTF-8" && /[\ud800-\udfff]/.test(value)) return true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0xfffd) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      // A high surrogate at the end of the string reads NaN here and is unpaired too.
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function matchesDecodedSqliteFingerprint(
  fingerprint: SqliteStorageFingerprint,
  snapshot: GrantRow,
): boolean {
  const [, encoding, entries] = fingerprint;
  return entries.every(([field, type, rawValue]) => {
    const value = snapshot[field];
    if (type === "null") return value === null && rawValue === null;
    if (typeof rawValue !== "string") return false;
    if (type === "text") {
      const text = (field === "grantedAt" || field === "revokedAt") && typeof value !== "string"
        ? (typeof timestampIdentity(value) === "string" ? timestampIdentity(value) : null)
        : value;
      if (typeof text !== "string" || hasLossyUnicode(text, encoding)) return false;
      return sqliteTextHex(text, encoding) === rawValue;
    }
    if (type === "integer") {
      if (field === "grantedAt" || field === "revokedAt") {
        const ts = timestampIdentity(value);
        return typeof ts === "string" && sqliteTextHex(ts, encoding) === rawValue;
      }
      if (typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value))) {
        return sqliteTextHex(String(value), encoding) === rawValue;
      }
      return false;
    }
    if (type === "real") {
      if (field === "grantedAt" || field === "revokedAt") {
        const ts = timestampIdentity(value);
        return typeof ts === "string" && ts === rawValue;
      }
      // A driver can round a stored 64-bit integer to an integral REAL past the safe range.
      return typeof value === "number" && (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
        sqliteRealText(value) === rawValue;
    }
    if (type === "blob") {
      return value instanceof Uint8Array && bytesToHex(value) === rawValue;
    }
    return false;
  });
}

function verifyLegacyGrantClassification(
  row: GrantRow,
  namespace: string,
  options: ReadLegacyGrantClassificationOptions,
  liveSqliteFingerprint?: SqliteStorageFingerprint | null,
): LegacyGrantClassification {
  if (!isRegionField(options?.regionField) || !isGrantIdentityPart(namespace) || typeof row.grantIdentity !== "string") {
    return { status: "unclassified" };
  }
  const column = partitionColumn(options.rowLevelNamespace);
  if (options.wrappedRow || !hasOwnProperty.call(row, "grantIncarnation") || !isGrantIdentityPart(row.grantIncarnation) ||
      (column && !hasOwnProperty.call(row, column)) ||
      [row.grantedAt, row.revokedAt].some((value) =>
        typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value))) {
    return { status: "unclassified" };
  }
  const storagePartition = column ? row[column] : null;
  if (storagePartition !== namespace && row.resourceNs !== namespace) {
    return { status: "unclassified" };
  }
  const region = storedRegion(row, options.regionField);
  if (region === null) return { status: "unclassified" };
  const snapshot = grantSnapshot(row, storagePartition, region);
  if (!snapshot) return { status: "unclassified" };
  let encoded: unknown;
  try {
    encoded = JSON.parse(row.grantIdentity);
  } catch {
    return { status: "unclassified" };
  }
  if (!Array.isArray(encoded) || (encoded.length !== 3 && encoded.length !== 4) || encoded[0] !== CLASSIFICATION_VERSION) {
    return { status: "unclassified" };
  }
  const recipientNs: unknown = encoded[2];
  if (recipientNs !== null && !isGrantIdentityPart(recipientNs)) return { status: "unclassified" };
  let markerFingerprint: SqliteStorageFingerprint | undefined;
  if (encoded.length === 4) {
    if (recipientNs === null) return { status: "unclassified" };
    const expectedFields = storageFingerprintFields(column, options.regionField);
    if (!isSqliteStorageFingerprint(encoded[3], expectedFields)) return { status: "unclassified" };
    markerFingerprint = encoded[3];
  }
  if (row.grantIdentity !== serializeClassification(snapshot, recipientNs, markerFingerprint)) {
    return { status: "unclassified" };
  }
  if (recipientNs === null) return { status: "quarantined" };
  if (row.resourceNs !== namespace || (column && storagePartition !== namespace)) {
    return { status: "unclassified" };
  }
  const scope = recordScope(snapshot);
  const principalId = snapshot.principalId;
  if (!scope || !isGrantPrincipalId(principalId)) return { status: "quarantined" };
  if (liveSqliteFingerprint !== undefined) {
    if (
      markerFingerprint === undefined ||
      liveSqliteFingerprint === null ||
      JSON.stringify(liveSqliteFingerprint) !== JSON.stringify(markerFingerprint)
    ) {
      return { status: "unclassified" };
    }
  } else if (markerFingerprint !== undefined && !matchesDecodedSqliteFingerprint(markerFingerprint, snapshot)) {
    return { status: "unclassified" };
  }
  return {
    status: "qualified",
    identity: { recipient: { namespace: recipientNs, principalId }, scope },
  };
}

/** Read from a complete stored row and the trusted namespace used to load it. */
export function readLegacyGrantClassification(
  row: GrantRow,
  namespace: string,
  options: ReadLegacyGrantClassificationOptions,
): LegacyGrantClassification {
  return verifyLegacyGrantClassification(row, namespace, options);
}

export interface ClassifyLegacyGrantIdentitiesOptions extends GrantStorageOptions {
  /** Server-selected namespace partition, or resource namespace when disabled. */
  namespace: string;
  /** Physical SQL column if the adapter maps the discriminator to another name. */
  storagePartitionColumn?: string;
  /** Supply authoritative evidence for the exact historical grant snapshot.
   * Directory matches by name, grantor identity, and the resource namespace
   * alone cannot establish the intended recipient namespace.
   */
  verifyRecipients?: (grant: GrantRow) => Promise<readonly QualifiedGrantRecipient[]>;
  dryRun?: boolean;
}

export type LegacyGrantClassificationResult = {
  id: unknown;
  storagePartition: unknown;
  locator?: string;
} & (
  | { outcome: "changed" }
  | { outcome: "planned" | "unchanged" | "written"; status: "qualified" | "quarantined" }
);

type GrantWrite = { grantIncarnation: string; grantIdentity: string };

type GrantCandidate = {
  row: GrantRow;
  storagePartition: unknown;
  locator?: string;
  /** False when a stored text value did not decode to the same bytes. */
  lossless?: boolean;
  /** Build a lossless SQLite storage fingerprint bound to the post-write incarnation. */
  storageFingerprint?: (grantIncarnation: string) => SqliteStorageFingerprint | null;
  compareAndSet(data: GrantWrite | null, unique: boolean): Promise<boolean>;
};

const utf8 = new TextEncoder();
type SqliteTextEncoding = "UTF-8" | "UTF-16le" | "UTF-16be";

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 1) {
    out += bytes[index].toString(16).padStart(2, "0");
  }
  return out.toUpperCase();
}

/** Hex of a string in the SQLite database text encoding, as `hex(CAST(x AS blob))` shows it. */
function sqliteTextHex(value: string, encoding: SqliteTextEncoding): string {
  if (encoding === "UTF-8") return bytesToHex(utf8.encode(value));
  const hex = (byte: number) => byte.toString(16).padStart(2, "0");
  let out = "";
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    const [first, second] = encoding === "UTF-16le" ? [unit & 0xff, unit >> 8] : [unit >> 8, unit & 0xff];
    out += hex(first) + hex(second);
  }
  return out.toUpperCase();
}

/** Exact text of a stored REAL. SQLite compares 0.0 and -0.0 as equal and shows
 * no sign for either, so a guarded write cannot tell them apart and both are "0". */
function sqliteRealText(value: number): string | null {
  return Number.isNaN(value) ? null : String(value);
}

/** Hosts that refuse the pragma (such as D1) store UTF-8. Assuming UTF-8 for an
 * unknown encoding can only quarantine a grant, never qualify a different value. */
async function sqliteTextEncoding(sql: NonNullable<Adapter["rawSql"]>): Promise<SqliteTextEncoding> {
  const encoding = await sql.query("PRAGMA encoding").then(([row]) => row && Object.values(row)[0], () => null);
  return encoding === "UTF-16le" || encoding === "UTF-16be" ? encoding : "UTF-8";
}

/** The SQLite fingerprint lists each field's storage type and exact bytes. A
 * driver can replace invalid UTF-8 with U+FFFD or round 64-bit integers outside
 * the JS safe integer range, which would name a different value. */
function decodesLosslessly(
  fingerprint: string, fields: string[], row: GrantRow, encoding: SqliteTextEncoding,
): boolean {
  const stored: unknown = JSON.parse(fingerprint);
  if (!Array.isArray(stored) || stored.length !== fields.length * 2) return false;
  return fields.every((field, index) => {
    const type = stored[index * 2];
    const expectedHex = stored[index * 2 + 1];
    const value = row[field];
    if (type === "text") {
      return typeof value === "string" && sqliteTextHex(value, encoding) === expectedHex;
    }
    if (type === "integer") {
      if (field === "grantedAt" || field === "revokedAt") {
        return typeof value === "string" && sqliteTextHex(value, encoding) === expectedHex;
      }
      if (typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value))) {
        return sqliteTextHex(String(value), encoding) === expectedHex;
      }
      return false;
    }
    if (type === "blob") {
      return value instanceof Uint8Array && bytesToHex(value) === expectedHex;
    }
    return true;
  });
}

type GrantStore = Pick<Adapter, "findMany" | "updateMany"> &
  Partial<Pick<Adapter, "id" | "rawSql" | "transaction" | "capabilities">>;

function isSweepCandidate(row: GrantRow, namespace: string, column: string | null): boolean {
  if (!column) return row.resourceNs === namespace;
  const partition = row[column];
  return partition === namespace ||
    (hasOwnProperty.call(row, column) && isMalformedPartition(partition) && row.resourceNs === namespace);
}

/** The one row stored for the requested id and partition. The id is compared
 * again here because a driver can bind an unpaired surrogate as U+FFFD, which
 * then matches another row. Rows with a malformed partition count only when the
 * requested partition has none, so they cannot hide it.
 * `isExact` compares stored values: malformed text can decode to the same string. */
function requestedGrant<Row extends GrantRow>(
  rows: readonly Row[], id: string, namespace: string, column: string | null, isExact: (row: Row) => boolean,
): Row | null {
  const candidates = rows.filter((row) => row.id === id && isSweepCandidate(row, namespace, column));
  const exact = candidates.filter(isExact);
  const matching = exact.length > 0 ? exact : candidates;
  return matching.length === 1 ? matching[0] : null;
}

const SQL_FIELDS = {
  id: "id",
  resourceType: "resource_type",
  resourceNs: "resource_ns",
  resourceId: "resource_id",
  principalId: "principal_id",
  level: "level",
  grantKind: "grant_kind",
  sourceRef: "source_ref",
  grantedBy: "granted_by",
  grantedAt: "granted_at",
  revokedAt: "revoked_at",
  grantIncarnation: "grant_incarnation",
  grantIdentity: "grant_identity",
};

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function buildSqliteStorageFingerprint(
  encoding: SqliteTextEncoding,
  storedSnapshot: readonly unknown[],
  fieldKeys: readonly string[],
  row: GrantRow,
  column: string | null,
  regionField: GrantStorageOptions["regionField"],
  overrideGrantIncarnation?: string,
): SqliteStorageFingerprint | null {
  if (storedSnapshot.length !== fieldKeys.length * 2) return null;
  const entries: SqliteStorageFingerprintEntry[] = [];
  for (const logicalField of storageFingerprintFields(column, regionField)) {
    if (logicalField === "grantIncarnation" && overrideGrantIncarnation !== undefined) {
      entries.push(["grantIncarnation", "text", sqliteTextHex(overrideGrantIncarnation, encoding)]);
      continue;
    }
    const sourceKey = logicalField === "resourceRegion"
      ? (regionField as string)
      : logicalField === "storagePartition"
        ? column!
        : logicalField;
    const index = fieldKeys.indexOf(sourceKey);
    if (index === -1) return null;
    const type = storedSnapshot[index * 2];
    const hex = storedSnapshot[index * 2 + 1];
    if (typeof type !== "string" || !SQLITE_STORAGE_TYPES.has(type)) return null;
    if (type === "null") {
      if (hex !== "" && hex !== null) return null;
      entries.push([logicalField, "null", null]);
      continue;
    }
    if (typeof hex !== "string") return null;
    if (type === "real") {
      const rawValue = row[sourceKey];
      const exact = typeof rawValue === "number" ? sqliteRealText(rawValue) : null;
      if (exact === null) return null;
      entries.push([logicalField, "real", exact]);
      continue;
    }
    entries.push([logicalField, type, hex]);
  }
  return ["sqlite", encoding, entries];
}

function validatePhysicalPartition(column: string | null, storagePartitionColumn?: string): string | null {
  if (storagePartitionColumn !== undefined && (!column || !isGrantIdentityPart(storagePartitionColumn))) {
    throw new TypeError("Invalid grant migration partition storage");
  }
  const physicalPartition = column && (storagePartitionColumn ?? column);
  if (
    physicalPartition && (
      /[?\0]/.test(physicalPartition) ||
      Object.values(SQL_FIELDS).includes(physicalPartition.toLowerCase()) ||
      ["resource_region", "_rowid_", ...SQL_PROJECTION_ALIASES].includes(physicalPartition.toLowerCase())
    )
  ) throw new TypeError("Invalid grant migration partition storage");
  return physicalPartition;
}

function sqlGrantProjectionAndSnapshot(
  fields: Record<string, string>,
  sqlite: boolean,
) {
  const stored = (field: string) => `g.${quoteIdentifier(field)}`;
  const fingerprint = (columns: string[]) => sqlite
    ? `json_array(${columns.flatMap((field) => [`typeof(${field})`, `hex(CAST(${field} AS blob))`]).join(", ")}) COLLATE BINARY`
    : `CAST(jsonb_build_array(${columns.join(", ")}) AS text) COLLATE "C"`;
  const equalText = (field: string) => sqlite
    ? `+${field} COLLATE BINARY = ?` : `CAST(${field} AS text) COLLATE "C" = ?`;
  const projections = Object.entries(fields).map(([logical, physical]) => {
    const field = stored(physical);
    const timestamp = logical === "grantedAt" || logical === "revokedAt";
    const projection = !timestamp ? field : sqlite
      ? `CASE WHEN typeof(${field}) = 'integer' THEN CAST(${field} AS text) ELSE ${field} END`
      : `CAST(${field} AS text)`;
    return `${projection} AS ${quoteIdentifier(logical)}`;
  });
  return {
    table: quoteIdentifier(GLOBAL_PERMISSIONS_TABLE),
    stored,
    fingerprint,
    equalText,
    projections,
    snapshot: fingerprint(Object.values(fields).map(stored)),
  };
}

/** Read and verify a grant classification from raw storage in a single snapshot.
 * Required on SQLite to verify qualified text values that contain U+FFFD or unpaired surrogates. */
export async function readStoredLegacyGrantClassification(
  db: GrantStore,
  id: string,
  options: ReadStoredLegacyGrantClassificationOptions,
): Promise<LegacyGrantClassification> {
  const { namespace, regionField, storagePartitionColumn } = options;
  if (!isGrantIdentityPart(namespace)) throw new TypeError("Invalid grant migration namespace");
  if (!isRegionField(regionField)) throw new TypeError("Invalid grant migration regionField");
  const column = partitionColumn(options.rowLevelNamespace);
  const physicalPartition = validatePhysicalPartition(column, storagePartitionColumn);
  const readOptions: ReadLegacyGrantClassificationOptions = {
    rowLevelNamespace: options.rowLevelNamespace,
    regionField,
  };
  if (db.rawSql) {
    const sql = db.rawSql;
    const sqlite = sql.dialect === "sqlite";
    if (!sqlite && sql.dialect !== "postgres") {
      throw new TypeError("Grant classification requires SQLite or PostgreSQL raw storage");
    }
    // Binding can turn an unpaired surrogate into U+FFFD, which names another grant.
    // PostgreSQL text cannot hold U+0000, and binding one fails the query.
    if (typeof id !== "string" || /[\uD800-\uDFFF]/u.test(id) || (!sqlite && id.includes("\0"))) {
      return { status: "unclassified" };
    }
    const fields = {
      ...SQL_FIELDS,
      ...(column && physicalPartition && { [column]: physicalPartition }),
      ...(regionField && { [regionField]: "resource_region" }),
    };
    const fieldKeys = Object.keys(fields);
    const { table, stored, equalText, projections, snapshot } = sqlGrantProjectionAndSnapshot(fields, sqlite);
    const partition = physicalPartition ? stored(physicalPartition) : null;
    const scope = partition
      ? `(${equalText(stored("resource_ns"))} OR ${equalText(partition)})`
      : equalText(stored("resource_ns"));
    const encoding = sqlite ? await sqliteTextEncoding(sql) : null;
    // The plain id predicate allows an index lookup. The exact comparisons decide the match.
    const rows = await sql.query(
      `SELECT ${projections.join(", ")}${sqlite ? `, ${snapshot} AS "__snapshot"` : ""},
         CASE WHEN ${equalText(partition ?? stored("resource_ns"))} THEN 1 ELSE 0 END AS "__exact"
       FROM ${table} AS g WHERE g."revoked_at" IS NULL AND ${stored("id")} = ?
         AND ${equalText(stored("id"))} AND ${scope}`,
      [namespace, id, id, namespace, ...(partition ? [namespace] : [])],
    );
    const match = requestedGrant(rows, id, namespace, column, (row) => Number(row.__exact) === 1);
    if (!match) return { status: "unclassified" };
    const { __snapshot, __exact, ...row } = match;
    for (const field of ["grantedAt", "revokedAt"] as const) {
      if (typeof timestampIdentity(row[field]) === "string") row[field] = Number(row[field]);
    }
    if (!sqlite) return verifyLegacyGrantClassification(row, namespace, readOptions);
    let liveFingerprint: SqliteStorageFingerprint | null = null;
    if (typeof __snapshot === "string") {
      try {
        const storedSnapshot: unknown = JSON.parse(__snapshot);
        if (Array.isArray(storedSnapshot)) {
          liveFingerprint = buildSqliteStorageFingerprint(
            encoding!, storedSnapshot, fieldKeys, row, column, regionField,
          );
        }
      } catch {
        liveFingerprint = null;
      }
    }
    return verifyLegacyGrantClassification(row, namespace, readOptions, liveFingerprint);
  }
  if (db.id !== "memory") throw new TypeError("Grant classification requires access to raw storage");
  if (typeof id !== "string") return { status: "unclassified" };
  const rows = await db.findMany<GrantRow>({
    model: GLOBAL_PERMISSIONS_TABLE,
    namespace,
    where: [
      { field: "id", operator: "eq", value: id },
      { field: "revokedAt", operator: "eq", value: null },
    ],
  });
  // A row without its stored partition is no candidate, so it reads as unclassified.
  const match = requestedGrant(rows, id, namespace, column, (row) => !column || row[column] === namespace);
  return match
    ? verifyLegacyGrantClassification(match, namespace, readOptions)
    : { status: "unclassified" };
}

async function selectSqlGrants(
  sql: NonNullable<Adapter["rawSql"]>,
  namespace: string,
  column: string | null,
  regionField: GrantStorageOptions["regionField"],
  storagePartitionColumn?: string,
): Promise<GrantCandidate[]> {
  const sqlite = sql.dialect === "sqlite";
  if (!sqlite && sql.dialect !== "postgres") {
    throw new TypeError("Grant classification requires SQLite or PostgreSQL raw storage");
  }
  const physicalPartition = validatePhysicalPartition(column, storagePartitionColumn);
  const fields = {
    ...SQL_FIELDS,
    ...(column && physicalPartition && { [column]: physicalPartition }),
    ...(regionField && { [regionField]: "resource_region" }),
  };
  const fieldEntries = Object.entries(fields);
  const fieldKeys = fieldEntries.map(([logical]) => logical);
  // Keep comparisons independent of the column's collation and affinity. The
  // fingerprint also preserves SQL types that a driver could otherwise coerce.
  const { table, stored, fingerprint, equalText, projections, snapshot } = sqlGrantProjectionAndSnapshot(fields, sqlite);
  const partition = physicalPartition ? stored(physicalPartition) : null;
  const id = stored("id");
  const key = fingerprint(partition ? [id, partition] : [id]);
  const locator = sqlite ? "CAST(g._rowid_ AS text)" : "g.tableoid::text || ':' || g.ctid::text";
  // PostgreSQL cannot use an index for the ctid locator, so the primary key
  // predicate keeps each guarded write to an index lookup.
  const locate = sqlite ? "g._rowid_ = CAST(? AS integer)" : `${id} = ? AND ${locator} = ?`;
  const scope = [equalText(stored("resource_ns")), ...(partition ? [equalText(partition)] : [])].join(" OR ");
  const encoding = sqlite ? await sqliteTextEncoding(sql) : null;
  const rows = await sql.query(
    `SELECT ${projections.join(", ")}, ${locator} AS "__locator", ${snapshot} AS "__snapshot", ${key} AS "__key"
     FROM ${table} AS g WHERE g."revoked_at" IS NULL AND (${scope}) ORDER BY g."id", "__locator"`,
    partition ? [namespace, namespace] : [namespace],
  );
  return rows.flatMap(({ __locator, __snapshot, __key, ...row }) => {
    if (typeof __locator !== "string" || typeof __snapshot !== "string" || typeof __key !== "string") {
      throw new TypeError("Grant classification requires a physical row and exact storage values");
    }
    if (!isSweepCandidate(row, namespace, column)) return [];
    const storedSnapshot: unknown = sqlite ? JSON.parse(__snapshot) : null;
    const lossless = !encoding || decodesLosslessly(__snapshot, fieldKeys, row, encoding);
    const realChecks: Array<{ physical: string; value: number }> = [];
    let exactRealValid = true;
    if (sqlite) {
      if (!Array.isArray(storedSnapshot) || storedSnapshot.length !== fieldEntries.length * 2) {
        exactRealValid = false;
      } else {
        for (let index = 0; index < fieldEntries.length; index += 1) {
          if (storedSnapshot[index * 2] !== "real") continue;
          const [logical, physical] = fieldEntries[index];
          const value = row[logical];
          if (typeof value !== "number") {
            exactRealValid = false;
            break;
          }
          if (Number.isFinite(value)) realChecks.push({ physical, value });
        }
      }
    }
    for (const field of ["grantedAt", "revokedAt"] as const) {
      if (typeof timestampIdentity(row[field]) === "string") row[field] = Number(row[field]);
    }
    return [{
      row,
      storagePartition: column ? row[column] : null,
      locator: __locator,
      lossless,
      storageFingerprint: encoding && Array.isArray(storedSnapshot)
        ? (grantIncarnation) => buildSqliteStorageFingerprint(
            encoding, storedSnapshot, fieldKeys, row, column, regionField, grantIncarnation,
          )
        : undefined,
      async compareAndSet(data: GrantWrite | null, unique: boolean) {
        if (!exactRealValid) return false;
        const params: RawSqlValue[] = data ? [data.grantIncarnation, data.grantIdentity] : [];
        if (!sqlite) params.push(String(row.id));
        params.push(__locator, __snapshot);
        for (const check of realChecks) params.push(check.value);
        if (unique) params.push(String(row.id), __key);
        const realGuard = realChecks.map(({ physical }) => `AND +${stored(physical)} = CAST(? AS real)`).join(" ");
        const guard = `WHERE ${locate} AND ${snapshot} = ? ${realGuard}
          ${unique ? `AND (SELECT count(*) FROM ${table} AS g WHERE ${id} = ? AND g."revoked_at" IS NULL AND ${key} = ?) = 1` : ""}`;
        const statement = data
          ? `UPDATE ${table} AS g SET "grant_incarnation" = ?, "grant_identity" = ? ${guard} RETURNING "id"`
          : `SELECT "id" FROM ${table} AS g ${guard}`;
        return (await sql.query(statement, params)).length === 1;
      },
    }];
  });
}

async function selectGrantCandidates(
  db: GrantStore,
  namespace: string,
  column: string | null,
  regionField: GrantStorageOptions["regionField"],
  storagePartitionColumn?: string,
): Promise<GrantCandidate[]> {
  if (db.rawSql) return selectSqlGrants(db.rawSql, namespace, column, regionField, storagePartitionColumn);
  if (db.id !== "memory") throw new TypeError("Grant classification requires access to raw storage");
  // The memory adapter stores one physical row per id and uses exact equality.
  const target = { model: GLOBAL_PERMISSIONS_TABLE, namespace };
  const rows = await db.findMany<GrantRow>({
    ...target,
    where: [{ field: "revokedAt", operator: "eq", value: null }],
    orderBy: [{ field: "id", direction: "asc" }],
  });
  if (column && rows.some((row) => !hasOwnProperty.call(row, column) || row[column] === undefined)) {
    throw new TypeError("Grant classification requires raw memory rows with the stored partition column");
  }
  const fields = [...SNAPSHOT_FIELDS, "grantIdentity", ...(column ? [column] : []), ...(regionField ? [regionField] : [])];
  return rows.filter((row) => isSweepCandidate(row, namespace, column)).map((storedRow) => {
    const row: GrantRow = { ...storedRow };
    const expected = fields.map((field) => ({
      field,
      present: hasOwnProperty.call(row, field),
      value: row[field],
    }));
    const matchesCurrent = (current: GrantRow): boolean => expected.every(({ field, present, value }) => {
      if (OPTIONAL_MIGRATION_FIELDS.has(field)) {
        return Object.is(current[field] ?? null, value ?? null);
      }
      return hasOwnProperty.call(current, field) === present && Object.is(current[field], value);
    });
    const lookupWhere: WhereClause[] = typeof row.id === "number" && Number.isNaN(row.id)
      ? [{ field: "id", operator: "in", value: [Number.NaN] }]
      : typeof row.id === "string" || typeof row.id === "number"
        ? [{ field: "id", operator: "eq", value: row.id }]
        : [];
    const updateWhere: WhereClause[] = expected.map(({ field, present, value }) => {
      if (OPTIONAL_MIGRATION_FIELDS.has(field)) {
        const normalized = value ?? null;
        return typeof normalized === "number" && Number.isNaN(normalized)
          ? { field, operator: "in" as const, value: [Number.NaN] }
          : { field, operator: "eq" as const, value: normalized };
      }
      // memoryAdapter evaluates `in` with Array.prototype.includes (SameValueZero),
      // atomically enforcing NaN, null (distinct from undefined), and undefined.
      return { field, operator: "in" as const, value: [present ? value : undefined] };
    });
    const hasSignedZero = expected.some(({ value }) => typeof value === "number" && value === 0);
    const runCompareAndSet = async (
      store: Pick<Adapter, "findMany" | "updateMany">,
      data: GrantWrite | null,
      transactional: boolean,
    ): Promise<boolean> => {
      const currentRows = await store.findMany<GrantRow>({ ...target, where: lookupWhere });
      const matching = currentRows.filter(matchesCurrent);
      if (matching.length !== 1) return false;
      if (!data) return true;
      // Without transactions, memoryAdapter `in`/`eq` use SameValueZero/===,
      // which cannot enforce Object.is(+0, -0) atomically at write time.
      if (!transactional && hasSignedZero) return false;
      return (await store.updateMany({ ...target, where: updateWhere, data })) === 1;
    };
    return {
      row,
      storagePartition: column ? row[column] : null,
      compareAndSet: async (data) => {
        if (db.capabilities?.transactions?.supported !== false && typeof db.transaction === "function") {
          try {
            return await db.transaction((trx) => runCompareAndSet(trx, data, true));
          } catch (error) {
            // The memory adapter clones its store for a transaction, which a stored function or symbol
            // prevents. The guarded write below then enforces the snapshot, or refuses a signed zero.
            if (!(error instanceof Error && error.name === "DataCloneError")) throw error;
          }
        }
        return runCompareAndSet(db, data, false);
      },
    };
  });
}

function samePartition(left: unknown, right: unknown): boolean {
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return left.length === right.length && left.every((byte, index) => byte === right[index]);
  }
  return Object.is(left, right);
}

/** Classify canonical SPV2 rows before the qualified lookup cutover. An
 * interrupted sweep can resume; each physical write guards its source row. */
export async function classifyLegacyGrantIdentities(
  db: GrantStore,
  options: ClassifyLegacyGrantIdentitiesOptions,
): Promise<LegacyGrantClassificationResult[]> {
  const { namespace, verifyRecipients, dryRun, regionField } = options;
  if (!isGrantIdentityPart(namespace)) throw new TypeError("Invalid grant migration namespace");
  if (!isRegionField(regionField)) throw new TypeError("Invalid grant migration regionField");
  const column = partitionColumn(options.rowLevelNamespace);
  const { storagePartitionColumn } = options;
  if (storagePartitionColumn !== undefined && (!column || !isGrantIdentityPart(storagePartitionColumn))) {
    throw new TypeError("Invalid grant migration partition storage");
  }
  const candidates = await selectGrantCandidates(db, namespace, column, regionField, storagePartitionColumn);
  const byId = new Map<unknown, GrantCandidate[]>();
  for (const candidate of candidates) {
    const group = byId.get(candidate.row.id);
    if (group) group.push(candidate);
    else byId.set(candidate.row.id, [candidate]);
  }
  const results: LegacyGrantClassificationResult[] = [];
  for (const candidate of candidates) {
    const { row, storagePartition } = candidate;
    const id = row.id;
    const key = typeof id !== "string" && candidate.locator !== undefined
      ? { id, storagePartition, locator: candidate.locator }
      : { id, storagePartition };
    const region = storedRegion(row, regionField);
    const snapshot = region === null ? null : grantSnapshot(row, storagePartition, region);
    if (!snapshot) {
      results.push({ ...key, outcome: "changed" });
      continue;
    }
    const unique = typeof id === "string" &&
      byId.get(id)!.filter((entry) => samePartition(entry.storagePartition, storagePartition)).length === 1;
    const eligible = candidate.lossless !== false && unique && (!column || storagePartition === namespace) &&
      snapshot.resourceNs === namespace && !Object.values(snapshot).some(isOpaqueValue) && recordScope(snapshot);
    const recipients = eligible && verifyRecipients ? await verifyRecipients(Object.freeze(snapshot)) : [];
    const recipientNs = recipients[0]?.namespace;
    const provenNs = isGrantIdentityPart(recipientNs) && recipients.every((recipient) =>
      recipient?.namespace === recipientNs && recipient.principalId === snapshot.principalId,
    ) ? recipientNs : null;
    const grantIncarnation = isGrantIdentityPart(snapshot.grantIncarnation)
      ? snapshot.grantIncarnation : LEGACY_CLASSIFICATION_PREFIX + randomUUID();
    const storageFingerprint = provenNs !== null && candidate.storageFingerprint
      ? candidate.storageFingerprint(grantIncarnation)
      : undefined;
    if (provenNs !== null && candidate.storageFingerprint && !storageFingerprint) {
      results.push({ ...key, outcome: "changed" });
      continue;
    }
    const grantIdentity = serializeClassification(
      { ...snapshot, grantIncarnation },
      provenNs,
      storageFingerprint ?? undefined,
    );
    const status = provenNs === null ? "quarantined" : "qualified";
    const unchanged = row.grantIdentity === grantIdentity;
    const matched = dryRun || await candidate.compareAndSet(
      unchanged ? null : { grantIdentity, grantIncarnation }, status === "qualified",
    );
    results.push(matched
      ? { ...key, status, outcome: unchanged ? "unchanged" : dryRun ? "planned" : "written" }
      : { ...key, outcome: "changed" });
  }
  return results;
}

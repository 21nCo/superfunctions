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
const CLASSIFICATION_VERSION = 2;
const LEGACY_CLASSIFICATION_PREFIX = "legacy-classification:";
const SQL_PROJECTION_ALIASES = ["__locator", "__snapshot", "__key"];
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

function serializeClassification(snapshot: GrantRow, recipientNs: string | null): string {
  return JSON.stringify([CLASSIFICATION_VERSION, {
    ...snapshot,
    grantedAt: timestampIdentity(snapshot.grantedAt),
    revokedAt: timestampIdentity(snapshot.revokedAt),
  }, recipientNs], (_, value: unknown) => {
    if (typeof value === "bigint") return { bigint: value.toString() };
    if (typeof value === "number" && !Number.isFinite(value)) return { number: String(value) };
    if (value instanceof Uint8Array) return { bytes: Array.from(value) };
    return value;
  });
}

/** Read from a complete stored row and the trusted namespace used to load it. */
export function readLegacyGrantClassification(
  row: GrantRow,
  namespace: string,
  options: ReadLegacyGrantClassificationOptions,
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
  if (!Array.isArray(encoded) || encoded[0] !== CLASSIFICATION_VERSION) return { status: "unclassified" };
  const recipientNs: unknown = encoded[2];
  if (recipientNs !== null && !isGrantIdentityPart(recipientNs)) return { status: "unclassified" };
  if (row.grantIdentity !== serializeClassification(snapshot, recipientNs)) {
    return { status: "unclassified" };
  }
  if (recipientNs === null) return { status: "quarantined" };
  if (row.resourceNs !== namespace || (column && storagePartition !== namespace)) {
    return { status: "unclassified" };
  }
  const scope = recordScope(snapshot);
  const principalId = snapshot.principalId;
  if (!scope || !isGrantPrincipalId(principalId)) return { status: "quarantined" };
  return {
    status: "qualified",
    identity: { recipient: { namespace: recipientNs, principalId }, scope },
  };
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

export type LegacyGrantClassificationResult = { id: string; storagePartition: unknown } & (
  | { outcome: "changed" }
  | { outcome: "planned" | "unchanged" | "written"; status: "qualified" | "quarantined" }
);

type GrantWrite = { grantIncarnation: string; grantIdentity: string };

type GrantCandidate = {
  row: GrantRow;
  storagePartition: unknown;
  /** False when a stored text value did not decode to the same bytes. */
  lossless?: boolean;
  compareAndSet(data: GrantWrite | null, unique: boolean): Promise<boolean>;
};

const utf8 = new TextEncoder();
type SqliteTextEncoding = "UTF-8" | "UTF-16le" | "UTF-16be";

/** Hex of a string in the SQLite database text encoding, as `hex(CAST(x AS blob))` shows it. */
function sqliteTextHex(value: string, encoding: SqliteTextEncoding): string {
  const hex = (byte: number) => byte.toString(16).padStart(2, "0");
  if (encoding === "UTF-8") return Array.from(utf8.encode(value), hex).join("").toUpperCase();
  let out = "";
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    const [first, second] = encoding === "UTF-16le" ? [unit & 0xff, unit >> 8] : [unit >> 8, unit & 0xff];
    out += hex(first) + hex(second);
  }
  return out.toUpperCase();
}

/** Hosts that refuse the pragma (such as D1) store UTF-8. Assuming UTF-8 for an
 * unknown encoding can only quarantine a grant, never qualify a different value. */
async function sqliteTextEncoding(sql: NonNullable<Adapter["rawSql"]>): Promise<SqliteTextEncoding> {
  const encoding = await sql.query("PRAGMA encoding").then(([row]) => row && Object.values(row)[0], () => null);
  return encoding === "UTF-16le" || encoding === "UTF-16be" ? encoding : "UTF-8";
}

/** The SQLite fingerprint lists each field's storage type and exact bytes. A
 * driver can replace invalid UTF-8 with U+FFFD, which would name another value. */
function decodesLosslessly(
  fingerprint: string, fields: string[], row: GrantRow, encoding: SqliteTextEncoding,
): boolean {
  const stored: unknown = JSON.parse(fingerprint);
  if (!Array.isArray(stored) || stored.length !== fields.length * 2) return false;
  return fields.every((field, index) => {
    if (stored[index * 2] !== "text") return true;
    const value = row[field];
    if (typeof value !== "string") return false;
    return sqliteTextHex(value, encoding) === stored[index * 2 + 1];
  });
}

type GrantStore = Pick<Adapter, "findMany" | "updateMany"> &
  Partial<Pick<Adapter, "id" | "rawSql">>;

function isSweepCandidate(row: GrantRow, namespace: string, column: string | null): boolean {
  if (!column) return row.resourceNs === namespace;
  const partition = row[column];
  return partition === namespace ||
    (hasOwnProperty.call(row, column) && isMalformedPartition(partition) && row.resourceNs === namespace);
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
  const physicalPartition = column && (storagePartitionColumn ?? column);
  if (
    physicalPartition && (
      /[?\0]/.test(physicalPartition) ||
      Object.values(SQL_FIELDS).includes(physicalPartition.toLowerCase()) ||
      ["resource_region", "_rowid_", ...SQL_PROJECTION_ALIASES].includes(physicalPartition.toLowerCase())
    )
  ) throw new TypeError("Invalid grant migration partition storage");
  const fields = {
    ...SQL_FIELDS,
    ...(column && physicalPartition && { [column]: physicalPartition }),
    ...(regionField && { [regionField]: "resource_region" }),
  };
  const table = quoteIdentifier(GLOBAL_PERMISSIONS_TABLE);
  // Keep comparisons independent of the column's collation and affinity. The
  // fingerprint also preserves SQL types that a driver could otherwise coerce.
  const fingerprint = (columns: string[]) => sqlite
    ? `json_array(${columns.flatMap((field) => [`typeof(${field})`, `hex(CAST(${field} AS blob))`]).join(", ")}) COLLATE BINARY`
    : `CAST(jsonb_build_array(${columns.join(", ")}) AS text) COLLATE "C"`;
  const stored = (field: string) => `g.${quoteIdentifier(field)}`;
  const snapshot = fingerprint(Object.values(fields).map(stored));
  const partition = physicalPartition ? stored(physicalPartition) : null;
  const id = stored("id");
  const key = fingerprint(partition ? [id, partition] : [id]);
  const locator = sqlite ? "CAST(g._rowid_ AS text)" : "g.tableoid::text || ':' || g.ctid::text";
  // PostgreSQL cannot use an index for the ctid locator, so the primary key
  // predicate keeps each guarded write to an index lookup.
  const locate = sqlite ? "g._rowid_ = CAST(? AS integer)" : `${id} = ? AND ${locator} = ?`;
  const equalText = (field: string) => sqlite
    ? `+${field} COLLATE BINARY = ?` : `CAST(${field} AS text) COLLATE "C" = ?`;
  const scope = [equalText(stored("resource_ns")), ...(partition ? [equalText(partition)] : [])].join(" OR ");
  const projections = Object.entries(fields).map(([logical, physical]) => {
    const field = stored(physical);
    const timestamp = logical === "grantedAt" || logical === "revokedAt";
    const projection = !timestamp ? field : sqlite
      ? `CASE WHEN typeof(${field}) = 'integer' THEN CAST(${field} AS text) ELSE ${field} END`
      : `CAST(${field} AS text)`;
    return `${projection} AS ${quoteIdentifier(logical)}`;
  });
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
    const lossless = !encoding || decodesLosslessly(__snapshot, Object.keys(fields), row, encoding);
    for (const field of ["grantedAt", "revokedAt"] as const) {
      if (typeof timestampIdentity(row[field]) === "string") row[field] = Number(row[field]);
    }
    return [{
      row,
      storagePartition: column ? row[column] : null,
      lossless,
      async compareAndSet(data: GrantWrite | null, unique: boolean) {
        const params: RawSqlValue[] = data ? [data.grantIncarnation, data.grantIdentity] : [];
        if (!sqlite) params.push(String(row.id));
        params.push(__locator, __snapshot);
        if (unique) params.push(String(row.id), __key);
        const guard = `WHERE ${locate} AND ${snapshot} = ?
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
  return rows.filter((row) => isSweepCandidate(row, namespace, column)).map((row) => {
    const fields = [...SNAPSHOT_FIELDS, "grantIdentity", ...(column ? [column] : []), ...(regionField ? [regionField] : [])];
    const where: WhereClause[] = fields.map((field) => ({ field, operator: "eq", value: row[field] ?? null }));
    return {
      row,
      storagePartition: column ? row[column] : null,
      compareAndSet: async (data) => (data
        ? await db.updateMany({ ...target, where, data })
        : (await db.findMany({ ...target, where })).length) === 1,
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
    if (typeof id !== "string") throw new TypeError("Grant migration requires a persisted grant id");
    const key = { id, storagePartition };
    const region = storedRegion(row, regionField);
    const snapshot = region === null ? null : grantSnapshot(row, storagePartition, region);
    if (!snapshot) {
      results.push({ ...key, outcome: "changed" });
      continue;
    }
    const unique = byId.get(id)!.filter((entry) => samePartition(entry.storagePartition, storagePartition)).length === 1;
    const eligible = candidate.lossless !== false && unique && (!column || storagePartition === namespace) &&
      snapshot.resourceNs === namespace && recordScope(snapshot);
    const recipients = eligible && verifyRecipients ? await verifyRecipients(Object.freeze(snapshot)) : [];
    const recipientNs = recipients[0]?.namespace;
    const provenNs = isGrantIdentityPart(recipientNs) && recipients.every((recipient) =>
      recipient?.namespace === recipientNs && recipient.principalId === snapshot.principalId,
    ) ? recipientNs : null;
    const grantIncarnation = isGrantIdentityPart(snapshot.grantIncarnation)
      ? snapshot.grantIncarnation : LEGACY_CLASSIFICATION_PREFIX + randomUUID();
    const grantIdentity = serializeClassification({ ...snapshot, grantIncarnation }, provenNs);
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

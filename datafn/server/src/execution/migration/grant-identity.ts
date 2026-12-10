import type { Adapter, RowLevelNamespaceConfig, WhereClause } from "@superfunctions/db";
import {
  isGrantIdentityPart,
  isGrantPrincipalId,
  type QualifiedGrantRecipient,
} from "../auth/principal-resolver.js";
import { GLOBAL_PERMISSIONS_TABLE, normalizeShareLevel } from "./spv2.js";

export const ADD_GRANT_IDENTITY_SQL =
  `ALTER TABLE "${GLOBAL_PERMISSIONS_TABLE}" ADD COLUMN "grant_identity" text`;

export type QualifiedRecordGrantIdentity = Readonly<{
  recipient: QualifiedGrantRecipient;
  scope: Readonly<{ resourceNs: string; resourceType: string; resourceId: string }>;
}>;

export type LegacyGrantClassification =
  | { status: "unclassified" }
  | { status: "quarantined" }
  | { status: "qualified"; identity: QualifiedRecordGrantIdentity };

// Require the stored fields shared by raw and namespaced adapter views.
const SNAPSHOT_FIELDS = [
  "id", "resourceType", "resourceNs", "resourceId", "principalId", "level",
  "grantKind", "sourceRef", "grantedBy", "grantedAt", "revokedAt",
] as const;
const CLASSIFICATION_VERSION = 1;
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
  /** Set only for rows loaded through the matching namespace wrapper. */
  wrappedRow?: boolean;
}

function partitionColumn(policy: GrantStorageOptions["rowLevelNamespace"]): string | null {
  if (policy === false || policy?.enabled === false) return null;
  const column = policy?.columnName?.trim() ?? "__ns";
  if (!column) throw new TypeError("Grant migration partition column cannot be blank");
  return column;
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
  if (!SNAPSHOT_FIELDS.every((field) => hasOwnProperty.call(row, field))) return null;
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
    (typeof value === "string" && /^-?\d+$/.test(value))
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
  // The verifier and guarded write still use the adapter's native values.
  const { storagePartition } = snapshot;
  return JSON.stringify([CLASSIFICATION_VERSION, {
    ...snapshot,
    storagePartition: typeof storagePartition === "bigint" ? { bigint: String(storagePartition) } : storagePartition,
    grantedAt: timestampIdentity(snapshot.grantedAt),
    revokedAt: timestampIdentity(snapshot.revokedAt),
  }, recipientNs]);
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
  const storagePartition = !column ? null : hasOwnProperty.call(row, column)
    ? row[column]
    : options.wrappedRow === true ? namespace : undefined;
  if (storagePartition !== namespace && !(isMalformedPartition(storagePartition) && row.resourceNs === namespace)) {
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
  if (!Array.isArray(encoded)) return { status: "unclassified" };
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

type GrantCandidate = { row: GrantRow; storagePartition: unknown };

async function selectGrantCandidates(
  db: Pick<Adapter, "findMany">,
  namespace: string,
  column: string | null,
): Promise<GrantCandidate[]> {
  const resourceNamespace: WhereClause = { field: "resourceNs", operator: "eq", value: namespace };
  const findActiveGrants = (scope: WhereClause[]) => db.findMany<GrantRow>({
    model: GLOBAL_PERMISSIONS_TABLE,
    namespace,
    where: [...scope, { field: "revokedAt", operator: "eq", value: null }],
    orderBy: [{ field: "id", direction: "asc" }],
  });
  if (!column) {
    const rows = await findActiveGrants([resourceNamespace]);
    return rows.map((row) => ({ row, storagePartition: null }));
  }

  const partition = { ...resourceNamespace, field: column };
  const scoped = await findActiveGrants([partition]);
  const candidates = scoped.map((row) => ({
    row,
    storagePartition: hasOwnProperty.call(row, column) ? row[column] : namespace,
  }));
  // Inequality can include NULL on non-SQL adapters. Only raw reads with an
  // explicit discriminator contribute to the disjoint supplemental scans.
  const missing = await findActiveGrants([resourceNamespace, { ...partition, value: null }]);
  for (const row of missing) {
    if (hasOwnProperty.call(row, column) && row[column] === null) {
      candidates.push({ row, storagePartition: null });
    }
  }
  const other = await findActiveGrants([resourceNamespace, { ...partition, operator: "ne" }]);
  for (const row of other) {
    const storagePartition = row[column];
    if (hasOwnProperty.call(row, column) && storagePartition !== null && isMalformedPartition(storagePartition)) {
      candidates.push({ row, storagePartition });
    }
  }
  return candidates;
}

function groupGrantCandidates(candidates: GrantCandidate[]): GrantCandidate[][] {
  const byId = new Map<unknown, Map<unknown, GrantCandidate[]>>();
  const groups: GrantCandidate[][] = [];
  for (const candidate of candidates) {
    const { row, storagePartition } = candidate;
    let partitions = byId.get(row.id);
    if (!partitions) {
      partitions = new Map();
      byId.set(row.id, partitions);
    }
    const partitionKey = guardValueKey(storagePartition);
    let group = partitions.get(partitionKey);
    if (!group) {
      group = [];
      partitions.set(partitionKey, group);
      groups.push(group);
    }
    group.push(candidate);
  }
  return groups;
}

function guardValueKey(value: unknown): unknown {
  if (typeof value === "string") return `text:${value}`;
  if (value instanceof ArrayBuffer) value = new Uint8Array(value);
  if (value instanceof Uint8Array) return `bytes:${value.join(",")}`;
  return value;
}

/** Classify canonical SPV2 rows in place. Each write compares the source row and
 * its prior classification, so interruption can be retried and a changed row
 * can be reconsidered on a later sweep. V1-only stores must backfill to SPV2
 * first. Run before the qualified lookup cutover.
 */
export async function classifyLegacyGrantIdentities(
  db: Pick<Adapter, "findMany" | "updateMany">,
  options: ClassifyLegacyGrantIdentitiesOptions,
): Promise<LegacyGrantClassificationResult[]> {
  const { namespace, verifyRecipients, dryRun, regionField } = options;
  if (!isGrantIdentityPart(namespace)) throw new TypeError("Invalid grant migration namespace");
  if (!isRegionField(regionField)) throw new TypeError("Invalid grant migration regionField");
  const model = GLOBAL_PERMISSIONS_TABLE;
  const column = partitionColumn(options.rowLevelNamespace);
  const candidates = await selectGrantCandidates(db, namespace, column);
  const results: LegacyGrantClassificationResult[] = [];
  for (const group of groupGrantCandidates(candidates)) {
    const { row: firstRow, storagePartition } = group[0]!;
    const id = firstRow.id;
    if (typeof id !== "string") {
      throw new TypeError("Grant migration requires a persisted grant id");
    }
    const key = { id, storagePartition };
    const snapshots: { snapshot: GrantRow; previous: unknown; where: WhereClause[]; count: number }[] = [];
    for (const { row } of group) {
      const region = storedRegion(row, regionField);
      if (region === null) {
        results.push({ ...key, outcome: "changed" });
        continue;
      }
      const snapshot = grantSnapshot(row, storagePartition, region);
      if (!snapshot) throw new TypeError("Grant migration requires a complete stored grant");
      const previous = row.grantIdentity ?? null;
      const where: WhereClause[] = SNAPSHOT_FIELDS.map((field) => ({ field, operator: "eq", value: snapshot[field] }));
      where.push({ field: "grantIdentity", operator: "eq", value: previous });
      if (region) where.push({ field: region.field, operator: "eq", value: region.value });
      if (column) where.push({ field: column, operator: "eq", value: storagePartition });
      // Identical rows match a single guarded statement. Compare its actual
      // bindings, since the marker normalizes some adapter values.
      const identical = snapshots.find((entry) =>
        entry.where.every(({ value }, index) => guardValueKey(value) === guardValueKey(where[index]!.value)),
      );
      if (identical) identical.count++;
      else snapshots.push({ snapshot, previous, where, count: 1 });
    }
    for (const { snapshot, previous, where, count } of snapshots) {
      const belongsToPartition = !column || storagePartition === namespace;
      const recipients = group.length === 1 && belongsToPartition && snapshot.resourceNs === namespace &&
        recordScope(snapshot) && verifyRecipients ? await verifyRecipients(Object.freeze(snapshot)) : [];
      const namespaceCandidate = recipients[0]?.namespace;
      const recipientNs = isGrantIdentityPart(namespaceCandidate) && recipients.every((recipient) =>
        recipient?.namespace === namespaceCandidate && recipient.principalId === snapshot.principalId,
      ) ? namespaceCandidate : null;
      const grantIdentity = serializeClassification(snapshot, recipientNs);
      const status = recipientNs === null ? "quarantined" : "qualified";
      const unchanged = previous === grantIdentity;
      const guard = { model, namespace, where };
      // No-op updates can report zero, so confirm every matching row by reading.
      const matched = dryRun || (unchanged
        ? (await db.findMany(guard)).length === count
        : (await db.updateMany({ ...guard, data: { grantIdentity } })) === count);
      const result: LegacyGrantClassificationResult = matched
        ? { ...key, status, outcome: unchanged ? "unchanged" : dryRun ? "planned" : "written" }
        : { ...key, outcome: "changed" };
      for (let index = 0; index < count; index++) results.push({ ...result });
    }
  }
  return results;
}

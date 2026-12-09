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

export type LegacyGrantClassificationResult = { id: string } & (
  | { outcome: "changed" }
  | { outcome: "planned" | "unchanged" | "written"; status: "qualified" | "quarantined" }
);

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
  const resourceNamespace: WhereClause = { field: "resourceNs", operator: "eq", value: namespace };
  const findActiveGrants = (scope: WhereClause[]) => db.findMany<GrantRow>({
    model,
    namespace,
    where: [
      ...scope,
      { field: "revokedAt", operator: "eq", value: null },
    ],
    orderBy: [{ field: "id", direction: "asc" }],
  });
  const partition = column ? { ...resourceNamespace, field: column } : resourceNamespace;
  const scopedRows = await findActiveGrants([partition]);
  const rows = new Map(scopedRows.map((row) => [row.id, row]));
  if (column) {
    // SQL inequality excludes NULL. The wrapper substitutes its own partition
    // predicate and strips the discriminator, so only raw reads add these rows.
    for (const filter of [
      { ...partition, value: null },
      { ...partition, operator: "ne" as const },
    ]) {
      const candidates = await findActiveGrants([resourceNamespace, filter]);
      for (const row of candidates) {
        if (hasOwnProperty.call(row, column) && isMalformedPartition(row[column]) && !rows.has(row.id)) {
          rows.set(row.id, row);
        }
      }
    }
  }

  const results: LegacyGrantClassificationResult[] = [];
  for (const row of rows.values()) {
    const id = row.id;
    if (typeof id !== "string") {
      throw new TypeError("Grant migration requires a persisted grant id");
    }
    const storagePartition = !column ? null : hasOwnProperty.call(row, column) ? row[column] : namespace;
    const region = storedRegion(row, regionField);
    if (region === null) {
      results.push({ id, outcome: "changed" });
      continue;
    }
    const snapshot = grantSnapshot(row, storagePartition, region);
    if (!snapshot) throw new TypeError("Grant migration requires a complete stored grant");
    const previous = row.grantIdentity ?? null;
    const belongsToPartition = !column || storagePartition === namespace;
    const recipients = belongsToPartition && row.resourceNs === namespace && recordScope(snapshot) && verifyRecipients
      ? await verifyRecipients(Object.freeze(snapshot))
      : [];
    const namespaceCandidate = recipients[0]?.namespace;
    const recipientNs = isGrantIdentityPart(namespaceCandidate) && recipients.every((recipient) =>
      recipient?.namespace === namespaceCandidate && recipient.principalId === snapshot.principalId,
    ) ? namespaceCandidate : null;
    const grantIdentity = serializeClassification(snapshot, recipientNs);
    const status = recipientNs === null ? "quarantined" : "qualified";
    const unchanged = previous === grantIdentity;
    if (dryRun) {
      results.push({ id, status, outcome: unchanged ? "unchanged" : "planned" });
      continue;
    }
    const where: WhereClause[] = SNAPSHOT_FIELDS.map((field) => ({ field, operator: "eq", value: snapshot[field] }));
    where.push({ field: "grantIdentity", operator: "eq", value: previous });
    if (region) where.push({ field: region.field, operator: "eq", value: region.value });
    if (column) where.push({ field: column, operator: "eq", value: storagePartition });
    const guard = { model, namespace, where };
    // A no-op update can report zero on adapters that count only changed rows.
    const matched = unchanged
      ? (await db.findMany({ ...guard, limit: 1 })).length === 1
      : (await db.updateMany({ ...guard, data: { grantIdentity } })) === 1;
    results.push(matched
      ? { id, status, outcome: unchanged ? "unchanged" : "written" }
      : { id, outcome: "changed" });
  }
  return results;
}

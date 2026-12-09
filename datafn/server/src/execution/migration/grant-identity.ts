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
const REGION_FIELDS = ["resourceRegion", "resource_region"] as const;
const hasOwnProperty = Object.prototype.hasOwnProperty;

type GrantRow = Readonly<Record<string, unknown>>;

interface GrantStorageOptions {
  /** Match the adapter's effective policy. Defaults to the __ns discriminator. */
  rowLevelNamespace?: false | RowLevelNamespaceConfig;
  /** Multi-region stores must declare the adapter field that holds the stored region.
   * Omit to bind a visible region alias, or use false for stores without a region field.
   */
  regionField?: false | (typeof REGION_FIELDS)[number];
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

function storedRegion(row: GrantRow, policy: GrantStorageOptions["regionField"]) {
  if (policy && (!hasOwnProperty.call(row, policy) || row[policy] === undefined)) return null;
  const field = policy === false ? undefined
    : policy ?? REGION_FIELDS.find((alias) => hasOwnProperty.call(row, alias));
  return { field, value: field ? row[field] ?? null : null };
}

function grantSnapshot(row: GrantRow, storagePartition: string | null, resourceRegion: unknown): GrantRow | null {
  if (!SNAPSHOT_FIELDS.every((field) => hasOwnProperty.call(row, field))) return null;
  return {
    ...Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, row[field] ?? null])),
    resourceRegion,
    storagePartition,
  };
}

function timestampIdentity(value: unknown): string | null | { invalid: string; value?: string } {
  if (value === null) return null;
  if (
    typeof value === "bigint" ||
    (typeof value === "number" && Number.isSafeInteger(value)) ||
    (typeof value === "string" && /^-?\d+$/.test(value))
  ) return BigInt(value).toString();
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
  return JSON.stringify([CLASSIFICATION_VERSION, {
    ...snapshot,
    grantedAt: timestampIdentity(snapshot.grantedAt),
    revokedAt: timestampIdentity(snapshot.revokedAt),
  }, recipientNs]);
}

/** Read from a complete stored row and the trusted namespace used to load it. */
export function readLegacyGrantClassification(
  row: GrantRow,
  namespace: string,
  options: ReadLegacyGrantClassificationOptions = {},
): LegacyGrantClassification {
  if (!isGrantIdentityPart(namespace) || typeof row.grantIdentity !== "string") {
    return { status: "unclassified" };
  }
  const column = partitionColumn(options.rowLevelNamespace);
  const storagePartition = !column ? null : hasOwnProperty.call(row, column)
    ? row[column]
    : options.wrappedRow === true ? namespace : undefined;
  if (
    (storagePartition !== namespace && storagePartition !== null) ||
    (storagePartition === null && row.resourceNs !== namespace)
  ) {
    return { status: "unclassified" };
  }
  const region = storedRegion(row, options.regionField);
  if (!region) return { status: "unclassified" };
  const snapshot = grantSnapshot(row, storagePartition, region.value);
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
  if (row.resourceNs !== namespace || (column && storagePartition === null)) {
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
  const { namespace, verifyRecipients, dryRun } = options;
  if (!isGrantIdentityPart(namespace)) throw new TypeError("Invalid grant migration namespace");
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
  const rows = await findActiveGrants(column ? [{ ...resourceNamespace, field: column }] : [resourceNamespace]);
  if (column) {
    const unpartitioned = await findActiveGrants([resourceNamespace, { field: column, operator: "eq", value: null }]);
    for (const row of unpartitioned) {
      // The wrapper substitutes its namespace predicate and strips the discriminator.
      if (hasOwnProperty.call(row, column) && row[column] === null) rows.push(row);
    }
  }

  const results: LegacyGrantClassificationResult[] = [];
  for (const row of rows) {
    const id = row.id;
    if (typeof id !== "string") {
      throw new TypeError("Grant migration requires a persisted grant id");
    }
    const unpartitioned = column !== null && row[column] === null;
    const storagePartition = column && !unpartitioned ? namespace : null;
    const region = storedRegion(row, options.regionField);
    if (!region) {
      results.push({ id, outcome: "changed" });
      continue;
    }
    const snapshot = grantSnapshot(row, storagePartition, region.value);
    if (!snapshot) throw new TypeError("Grant migration requires a complete stored grant");
    const previous = row.grantIdentity ?? null;
    const recipients = !unpartitioned && row.resourceNs === namespace && recordScope(snapshot) && verifyRecipients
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
    if (region.field) where.push({ field: region.field, operator: "eq", value: region.value });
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

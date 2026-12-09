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
const hasOwnProperty = Object.prototype.hasOwnProperty;

type GrantRow = Readonly<Record<string, unknown>>;

interface GrantPartitionOptions {
  /** Match the adapter's effective policy. Defaults to the __ns discriminator. */
  rowLevelNamespace?: false | RowLevelNamespaceConfig;
}

export interface ReadLegacyGrantClassificationOptions extends GrantPartitionOptions {
  /** Set only for rows loaded through the matching namespace wrapper. */
  wrappedRow?: boolean;
}

function partitionColumn(policy: GrantPartitionOptions["rowLevelNamespace"]): string | null {
  if (policy === false || policy?.enabled === false) return null;
  const column = policy?.columnName?.trim() ?? "__ns";
  if (!column) throw new TypeError("Grant migration partition column cannot be blank");
  return column;
}

function storedRegionField(row: GrantRow): "resourceRegion" | "resource_region" | undefined {
  if (hasOwnProperty.call(row, "resourceRegion")) return "resourceRegion";
  if (hasOwnProperty.call(row, "resource_region")) return "resource_region";
}

function grantSnapshot(row: GrantRow, storagePartition: string | null): GrantRow | null {
  if (!SNAPSHOT_FIELDS.every((field) => hasOwnProperty.call(row, field))) return null;
  const regionField = storedRegionField(row);
  return {
    ...Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, row[field] ?? null])),
    resourceRegion: regionField ? row[regionField] ?? null : null,
    storagePartition,
  };
}

function recordScope(row: GrantRow): QualifiedRecordGrantIdentity["scope"] | null {
  const { resourceNs, resourceType, resourceId } = row;
  if (
    row.grantKind !== "record" || row.sourceRef != null || row.revokedAt != null ||
    !isGrantIdentityPart(row.id) ||
    !isGrantPrincipalId(row.principalId) || !normalizeShareLevel(row.level) ||
    !isGrantIdentityPart(resourceNs) || !isGrantIdentityPart(resourceType) ||
    typeof resourceId !== "string" || resourceId.trim().length === 0 || resourceId === "*"
  ) return null;
  return { resourceNs, resourceType, resourceId };
}

function serializeClassification(snapshot: GrantRow, recipientNs: string | null): string {
  return JSON.stringify([CLASSIFICATION_VERSION, snapshot, recipientNs]);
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
  const inPartition = column
    ? (hasOwnProperty.call(row, column) ? row[column] === namespace : options.wrappedRow === true)
    : row.resourceNs === namespace;
  if (!inPartition) {
    return { status: "unclassified" };
  }
  const snapshot = grantSnapshot(row, column ? namespace : null);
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
  if (row.resourceNs !== namespace) return { status: "unclassified" };
  const scope = recordScope(snapshot);
  const principalId = snapshot.principalId;
  if (!scope || !isGrantPrincipalId(principalId)) return { status: "quarantined" };
  return {
    status: "qualified",
    identity: { recipient: { namespace: recipientNs, principalId }, scope },
  };
}

export interface ClassifyLegacyGrantIdentitiesOptions extends GrantPartitionOptions {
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
  const namespaceWhere: WhereClause = { field: column ?? "resourceNs", operator: "eq", value: namespace };
  const rows = await db.findMany<Record<string, unknown>>({
    model,
    namespace,
    where: [
      namespaceWhere,
      { field: "revokedAt", operator: "eq", value: null },
    ],
    orderBy: [{ field: "id", direction: "asc" }],
  });

  const results: LegacyGrantClassificationResult[] = [];
  for (const row of rows) {
    const id = row.id;
    if (typeof id !== "string") {
      throw new TypeError("Grant migration requires a persisted grant id");
    }
    // Both the raw predicate and the wrapper select the physical partition.
    const snapshot = grantSnapshot(row, column ? namespace : null);
    if (!snapshot) throw new TypeError("Grant migration requires a complete stored grant");
    const previous = row.grantIdentity ?? null;
    const regionField = storedRegionField(row);
    const recipients = row.resourceNs === namespace && recordScope(snapshot) && verifyRecipients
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
    if (regionField) where.push({ field: regionField, operator: "eq", value: snapshot.resourceRegion });
    if (column) where.push(namespaceWhere);
    const affected = await db.updateMany({ model, namespace, where, data: { grantIdentity } });
    results.push(affected === 1
      ? { id, status, outcome: unchanged ? "unchanged" : "written" }
      : { id, outcome: "changed" });
  }
  return results;
}

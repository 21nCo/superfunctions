import type { Adapter, WhereClause } from "@superfunctions/db";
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

function storedRegionField(row: GrantRow): "resourceRegion" | "resource_region" | undefined {
  if (hasOwnProperty.call(row, "resourceRegion")) return "resourceRegion";
  if (hasOwnProperty.call(row, "resource_region")) return "resource_region";
}

function grantSnapshot(row: GrantRow): GrantRow | null {
  if (!SNAPSHOT_FIELDS.every((field) => hasOwnProperty.call(row, field))) return null;
  const regionField = storedRegionField(row);
  return {
    ...Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, row[field] ?? null])),
    resourceRegion: regionField ? row[regionField] ?? null : null,
  };
}

function matchesGrantNamespace(row: GrantRow, namespace: string): boolean {
  return row.resourceNs === namespace && (!hasOwnProperty.call(row, "__ns") || row.__ns === namespace);
}

function recordScope(row: GrantRow): QualifiedRecordGrantIdentity["scope"] | null {
  const { resourceNs, resourceType, resourceId } = row;
  if (
    row.grantKind !== "record" || row.sourceRef != null || row.revokedAt != null ||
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
): LegacyGrantClassification {
  if (!isGrantIdentityPart(namespace) || typeof row.grantIdentity !== "string") {
    return { status: "unclassified" };
  }
  const snapshot = grantSnapshot(row);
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
  if (!matchesGrantNamespace(row, namespace)) return { status: "unclassified" };
  const scope = recordScope(snapshot);
  const principalId = snapshot.principalId;
  if (!scope || !isGrantPrincipalId(principalId)) return { status: "quarantined" };
  return {
    status: "qualified",
    identity: { recipient: { namespace: recipientNs, principalId }, scope },
  };
}

export interface ClassifyLegacyGrantIdentitiesOptions {
  /** Server-selected resource namespace to rehearse or backfill. */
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
  const rows = await db.findMany<Record<string, unknown>>({
    model,
    namespace,
    where: [
      { field: "resourceNs", operator: "eq", value: namespace },
      { field: "revokedAt", operator: "eq", value: null },
    ],
    orderBy: [{ field: "id", direction: "asc" }],
  });

  const results: LegacyGrantClassificationResult[] = [];
  for (const row of rows) {
    if (row.resourceNs !== namespace) continue;
    const id = row.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new TypeError("Grant migration requires a persisted grant id");
    }
    const snapshot = grantSnapshot(row);
    if (!snapshot) throw new TypeError("Grant migration requires a complete stored grant");
    const previous = row.grantIdentity ?? null;
    const regionField = storedRegionField(row);
    const physicalNamespace = hasOwnProperty.call(row, "__ns") ? row.__ns ?? null : undefined;
    const recipients = matchesGrantNamespace(row, namespace) && recordScope(snapshot) && verifyRecipients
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
    // The namespace wrapper adds its own predicate. Preserve the physical
    // partition guard for raw adapters that expose the column.
    if (physicalNamespace !== undefined) where.push({ field: "__ns", operator: "eq", value: physicalNamespace });
    const affected = await db.updateMany({ model, namespace, where, data: { grantIdentity } });
    results.push(affected === 1
      ? { id, status, outcome: unchanged ? "unchanged" : "written" }
      : { id, outcome: "changed" });
  }
  return results;
}

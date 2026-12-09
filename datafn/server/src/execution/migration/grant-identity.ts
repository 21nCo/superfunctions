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

// Use the canonical stored fields shared by raw and namespaced adapter views.
// Adapter partition columns and query decorations are separate from this marker.
const SNAPSHOT_FIELDS = [
  "id", "resourceType", "resourceNs", "resourceId", "principalId", "level",
  "grantKind", "sourceRef", "grantedBy", "grantedAt", "revokedAt",
] as const;
const CLASSIFICATION_VERSION = 1;

type GrantRow = Readonly<Record<string, unknown>>;

function grantSnapshot(row: GrantRow): GrantRow {
  return Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, row[field] ?? null]));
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

/** Read the classification only if it still describes this exact grant. */
export function readLegacyGrantClassification(row: GrantRow): LegacyGrantClassification {
  if (typeof row.grantIdentity !== "string") return { status: "unclassified" };
  if (row.__ns != null && row.__ns !== row.resourceNs) return { status: "unclassified" };
  let encoded: unknown;
  try {
    encoded = JSON.parse(row.grantIdentity);
  } catch {
    return { status: "unclassified" };
  }
  if (!Array.isArray(encoded)) return { status: "unclassified" };
  const recipientNs: unknown = encoded[2];
  if (recipientNs !== null && !isGrantIdentityPart(recipientNs)) return { status: "unclassified" };
  if (row.grantIdentity !== serializeClassification(grantSnapshot(row), recipientNs)) {
    return { status: "unclassified" };
  }
  if (recipientNs === null) return { status: "quarantined" };
  const scope = recordScope(row);
  if (!scope || !isGrantPrincipalId(row.principalId)) return { status: "quarantined" };
  return {
    status: "qualified",
    identity: { recipient: { namespace: recipientNs, principalId: row.principalId }, scope },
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
    if (row.resourceNs !== namespace || (row.__ns != null && row.__ns !== namespace)) continue;
    const id = row.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new TypeError("Grant migration requires a persisted grant id");
    }
    const snapshot = Object.freeze(grantSnapshot(row));
    const previous = row.grantIdentity ?? null;
    const recipients = recordScope(snapshot) && verifyRecipients ? await verifyRecipients(snapshot) : [];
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
    const where = Object.entries({ ...snapshot, grantIdentity: previous })
      .map(([field, value]): WhereClause => ({ field, operator: "eq", value }));
    // The namespace wrapper adds its own predicate. Preserve the physical
    // partition guard for raw adapters that expose the column.
    if ("__ns" in row) where.push({ field: "__ns", operator: "eq", value: row.__ns ?? null });
    const affected = await db.updateMany({ model, namespace, where, data: { grantIdentity } });
    results.push(affected === 1
      ? { id, status, outcome: unchanged ? "unchanged" : "written" }
      : { id, outcome: "changed" });
  }
  return results;
}

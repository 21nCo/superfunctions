import { expect } from "vitest";
import type { Adapter, RawSqlValue } from "@superfunctions/db";
import { createMemoryIndexedDirectoryStore } from "@superfunctions/db/adapters";
import {
  classifyLegacyGrantIdentities,
  readLegacyGrantClassification,
  type ClassifyLegacyGrantIdentitiesOptions,
} from "../../src/execution/migration/grant-identity.js";
import {
  GLOBAL_PERMISSIONS_TABLE,
  getLegacyPermissionsTable,
  setSpv2MigrationRuntimeConfig,
} from "../../src/execution/migration/spv2.js";
import { rollbackDatafnPermissionGrantAfterFailedShare } from "../../src/execution/mutation/share.js";
import {
  indexDatafnPermissionGrant,
  queryDatafnPermissionGrants,
} from "../../src/plugins/multi-region.js";

export const grantNamespace = "org:owner";
const recipient = { namespace: "org:recipient", principalId: "user:sam" };
type VerifyRecipients = NonNullable<ClassifyLegacyGrantIdentitiesOptions["verifyRecipients"]>;
type GrantRow = Parameters<VerifyRecipients>[0];

export function proveGrantRecipient(beforeProof?: (row: GrantRow) => void | Promise<void>): VerifyRecipients {
  return async (row) => {
    await beforeProof?.(row);
    return [recipient];
  };
}

export async function loadGrant(db: Adapter, id: string, namespace = grantNamespace): Promise<GrantRow> {
  const row = await db.findOne<GrantRow>({
    model: GLOBAL_PERMISSIONS_TABLE, namespace, where: [{ field: "id", operator: "eq", value: id }],
  });
  if (!row) throw new Error(`Missing fixture grant ${id}`);
  return row;
}

export async function seedLegacyGrant(
  db: Adapter,
  id: string,
  resourceId: string,
  grantedAt: number,
  storageFields: Partial<Record<
    "__ns" | "tenant_key" | "resource_id" | "resource_ns" | "resource_region" | "revoked_at" | "level",
    RawSqlValue
  >> = {},
): Promise<void> {
  const row = {
    id, resource_type: "notes", resource_ns: grantNamespace, resource_id: resourceId,
    principal_id: recipient.principalId, level: "viewer", grant_kind: "record",
    source_ref: null, granted_by: "user:owner", granted_at: grantedAt, revoked_at: null,
    ...storageFields,
  };
  const fields = Object.keys(row);
  await db.rawSql!.execute(
    `INSERT INTO ${GLOBAL_PERMISSIONS_TABLE} (${fields.join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`,
    Object.values(row),
  );
}

export function rejectGrantProof(label: string) {
  return proveGrantRecipient(() => { throw new Error(`${label} reached the verifier`); });
}

export async function moveGrantPartition(
  db: Adapter, column: "__ns" | "tenant_key", id: string, partition: string | null,
): Promise<void> {
  await db.rawSql!.execute(`UPDATE ${GLOBAL_PERMISSIONS_TABLE} SET ${column} = ? WHERE id = ?`, [partition, id]);
}

/** The dialect fixture seeds grants a and b, then applies the additive ALTER. */
export async function rehearseInterruptedGrantClassification({
  db, retryDb = db, editSecondGrant, editedFields, grantedAt, rowLevelNamespace, regionField,
}: {
  db: Adapter;
  retryDb?: Adapter;
  editSecondGrant: () => Promise<void>;
  editedFields: GrantRow;
  grantedAt: number;
  rowLevelNamespace?: ClassifyLegacyGrantIdentitiesOptions["rowLevelNamespace"];
  regionField: ClassifyLegacyGrantIdentitiesOptions["regionField"];
}): Promise<void> {
  const namespace = grantNamespace;
  const proof = proveGrantRecipient();
  const storagePartition = rowLevelNamespace === false ? null : namespace;
  const qualified = (resourceId: string) => ({
    status: "qualified",
    identity: { recipient, scope: { resourceNs: namespace, resourceType: "notes", resourceId } },
  });
  const classify = (adapter: Adapter, verifyRecipients = proof, dryRun = false) =>
    classifyLegacyGrantIdentities(adapter, { namespace, verifyRecipients, dryRun, rowLevelNamespace, regionField });
  const read = async (adapter: Adapter, id: string) =>
    readLegacyGrantClassification(await loadGrant(adapter, id), namespace, { rowLevelNamespace, regionField });

  expect((await classify(db, proof, true)).map(({ outcome }) => outcome)).toEqual(["planned", "planned"]);
  expect(await loadGrant(db, "a")).toMatchObject({ grantIdentity: null });
  await expect(classify(db, proveGrantRecipient((row) => {
    if (row.id === "b") throw new Error("interrupted");
    expect(row.grantedAt).toBe(grantedAt);
  }))).rejects.toThrow("interrupted");
  expect(await read(db, "a")).toEqual(qualified("note-1"));

  expect(await classify(retryDb, proveGrantRecipient(async (row) => {
    if (row.id === "b") await editSecondGrant();
  }))).toEqual([
    { id: "a", storagePartition, status: "qualified", outcome: "unchanged" },
    { id: "b", storagePartition, outcome: "changed" },
  ]);
  expect(await loadGrant(db, "b")).toMatchObject({ ...editedFields, grantIdentity: null, grantedAt });
  expect(await classify(retryDb)).toEqual([
    { id: "a", storagePartition, status: "qualified", outcome: "unchanged" },
    { id: "b", storagePartition, status: "qualified", outcome: "written" },
  ]);
  expect(await read(db, "b")).toEqual(qualified("note-2"));
  const classified = await loadGrant(db, "b");
  expect(classified.grantIncarnation).toEqual(expect.any(String));
  expect(readLegacyGrantClassification({ ...classified, grantIncarnation: null }, namespace, {
    rowLevelNamespace, regionField,
  })).toEqual({ status: "unclassified" });
}

/** DATA-157 item 4: legacy rollback without compensationExpectedCanonical must not
 * resurrect the legacy mirror when the canonical row is gone, and must clean up any
 * surviving failed-share legacy mirror while canonical stays absent. */
export async function rehearseLegacyRollbackWithoutCanonicalRow(db: Adapter): Promise<void> {
  const resource = "notes";
  const legacyTableName = getLegacyPermissionsTable(resource);
  const resourceId = "note-legacy-rollback";
  const principalId = "user:partner";
  const permissionId = `${resource}:${grantNamespace}:${resourceId}:${principalId}`;
  const legacyId = `${resource}:${resourceId}:${principalId}`;
  const directory = createMemoryIndexedDirectoryStore();
  const multiRegionRuntime = { regionId: "region:test", directory };
  const priorCanonical = {
    id: permissionId,
    resourceType: resource,
    resourceNs: grantNamespace,
    resourceId,
    principalId,
    level: "viewer",
    grantKind: "record",
    sourceRef: null,
    grantedBy: "user:owner",
    grantedAt: 1,
    revokedAt: null,
    grantIncarnation: null,
  };
  const priorLegacy = {
    id: legacyId,
    resourceId,
    userId: principalId,
    level: "viewer",
    grantedBy: "user:owner",
    grantedAt: 1,
    revokedAt: null,
  };

  setSpv2MigrationRuntimeConfig({ readMode: "dual", writeMode: "dual", warnOnLegacyApi: true });

  const cases = [
    { seedOrphanMirror: false, snapshotLegacy: priorLegacy },
    { seedOrphanMirror: true, snapshotLegacy: priorLegacy },
    { seedOrphanMirror: true, snapshotLegacy: null },
  ] as const;

  for (const scenario of cases) {
    await indexDatafnPermissionGrant(priorCanonical, multiRegionRuntime);
    await expect(
      queryDatafnPermissionGrants({ principalId, resourceType: resource }, multiRegionRuntime),
    ).resolves.toHaveLength(1);
    if (scenario.seedOrphanMirror) {
      await db.create({
        model: legacyTableName,
        namespace: grantNamespace,
        data: { ...priorLegacy, level: "editor", grantedAt: 2 },
      });
    }

    await rollbackDatafnPermissionGrantAfterFailedShare(
      db,
      { resource, id: resourceId, shareWith: { principalId } },
      grantNamespace,
      multiRegionRuntime,
      {
        permissionId,
        resource,
        resourceId,
        principalId,
        canonical: priorCanonical,
        legacyManaged: true,
        legacy: scenario.snapshotLegacy,
      },
    );

    await expect(
      db.findMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace: grantNamespace }),
    ).resolves.toEqual([]);
    await expect(
      db.findMany({ model: legacyTableName, where: [], namespace: grantNamespace }),
    ).resolves.toEqual([]);
    await expect(
      queryDatafnPermissionGrants({ principalId, resourceType: resource }, multiRegionRuntime),
    ).resolves.toEqual([]);
  }
}

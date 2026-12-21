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

export function createLegacyRollbackFixture(resourceId: string) {
  const resource = "notes";
  const principalId = "user:partner";
  const legacyTableName = getLegacyPermissionsTable(resource);
  const permissionId = `${resource}:${grantNamespace}:${resourceId}:${principalId}`;
  const legacyId = `${resource}:${resourceId}:${principalId}`;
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
  const snapshot = {
    permissionId,
    resource,
    resourceId,
    principalId,
    canonical: priorCanonical,
    legacyManaged: true,
    legacy: null as Record<string, unknown> | null,
  };
  return {
    resource,
    resourceId,
    principalId,
    legacyTableName,
    permissionId,
    legacyId,
    priorCanonical,
    priorLegacy,
    snapshot,
  };
}

/** DATA-157 item 4: legacy rollback without compensationExpectedCanonical must not
 * resurrect the legacy mirror when the canonical row is gone, must preserve a
 * pre-existing V1-only grant (canonical=null, legacy!=null), and must clean up
 * any surviving failed-share legacy mirror even after writeMode changes to v2. */
export async function rehearseLegacyRollbackWithoutCanonicalRow(db: Adapter): Promise<void> {
  const {
    resource,
    resourceId,
    principalId,
    legacyTableName,
    permissionId,
    legacyId,
    priorCanonical,
    priorLegacy,
  } = createLegacyRollbackFixture("note-legacy-rollback");
  const directory = createMemoryIndexedDirectoryStore();
  const multiRegionRuntime = { regionId: "region:test", directory };

  const missingCanonicalCases = [
    { seedOrphanMirror: false, snapshotLegacy: priorLegacy, writeMode: "dual" as const },
    { seedOrphanMirror: true, snapshotLegacy: priorLegacy, writeMode: "dual" as const },
    { seedOrphanMirror: true, snapshotLegacy: null, writeMode: "dual" as const },
    { seedOrphanMirror: true, snapshotLegacy: priorLegacy, writeMode: "v2" as const },
  ];

  for (const scenario of missingCanonicalCases) {
    setSpv2MigrationRuntimeConfig({ readMode: "dual", writeMode: scenario.writeMode, warnOnLegacyApi: true });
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

  // Pre-existing V1-only grant (canonical=null, legacy!=null): rollback must
  // restore the prior V1 grant both when canonical was never inserted and when
  // a failed first share inserted a legacy-incarnation canonical row.
  setSpv2MigrationRuntimeConfig({ readMode: "dual", writeMode: "dual", warnOnLegacyApi: true });
  for (const seedFailedCanonical of [false, true]) {
    if (seedFailedCanonical) {
      await db.create({
        model: GLOBAL_PERMISSIONS_TABLE,
        namespace: grantNamespace,
        data: { ...priorCanonical, level: "editor", grantedAt: 2 },
      });
    }
    await db.upsert({
      model: legacyTableName,
      namespace: grantNamespace,
      where: [{ field: "id", operator: "eq", value: legacyId }],
      create: { ...priorLegacy, level: "editor", grantedAt: 2 },
      update: { level: "editor", grantedAt: 2 },
      conflictTarget: "id",
    });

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
        canonical: null,
        legacyManaged: true,
        legacy: priorLegacy,
      },
    );

    await expect(
      db.findMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace: grantNamespace }),
    ).resolves.toEqual([]);
    await expect(
      db.findMany({ model: legacyTableName, where: [], namespace: grantNamespace }),
    ).resolves.toEqual([expect.objectContaining({ id: legacyId, level: "viewer" })]);
    await db.deleteMany({ model: legacyTableName, where: [], namespace: grantNamespace });
  }
}

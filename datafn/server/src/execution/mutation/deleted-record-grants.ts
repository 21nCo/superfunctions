import { resolveCapabilities } from "@datafn/core";
import type { Adapter } from "@superfunctions/db";
import type { DatafnSchema } from "../../core-types.js";
import { logWithoutFailing, type DatafnLogger } from "../../logger.js";
import { getLegacyPermissionsTable, getSpv2MigrationRuntimeConfig, GLOBAL_PERMISSIONS_TABLE, isTableOfApp } from "../migration/spv2.js";
import { enqueuePermissionDirectorySync } from "./permission-directory-outbox.js";
import { ERASE_GRANTS_OPERATION, holdsExactly, type DatafnErasedPermissionGrant } from "./share.js";

/** Below the 65,535 bytes of a MySQL text column, which can cut a longer task without an error: at most three bytes each. */
const TASK_CHARACTERS = 20_000;

type StoredGrant = DatafnErasedPermissionGrant & { resourceType?: string | null; grantKind?: string; grantedAt?: unknown; grantIncarnation?: string | null };

/**
 * Removes the shares of a record that a push has deleted, so a record that later gets the same id
 * starts without them. Runs once the delete has settled, outside its transaction: when a table
 * cannot be read or cleared, for whatever reason, the shares that could not be removed stay, a
 * warning names the table, and the delete stands. Returns the tasks that update the permission
 * directory of several regions. Shares in the older table end only with a record that this delete
 * has removed, as that table does not tell which namespace a share belongs to.
 */
export async function removeDeletedRecordGrants({ db, schema, resource, id, removed, namespace, regionId, logger }: {
  db: Adapter; schema: DatafnSchema; resource: string; id: string; removed: boolean; namespace: string; regionId?: string; logger?: DatafnLogger;
}): Promise<string[]> {
  const definition = schema.resources.find(({ name }) => name === resource);
  const capabilities = definition ? resolveCapabilities(schema.capabilities as any, definition.capabilities as any) : [];
  if (!capabilities.some((entry) => typeof entry === "object" && "shareable" in entry)) return [];

  const { readMode, writeMode } = getSpv2MigrationRuntimeConfig();
  const matching = (values: object) => Object.entries(values).map(([field, value]) => ({ field, operator: "eq" as const, value }));
  const inGlobalTable = { resourceType: resource, resourceNs: namespace, resourceId: id };
  const taskIds: string[] = [];
  for (const older of removed && (readMode !== "v2" || writeMode === "dual") ? [false, true] : [false]) {
    const model = older ? getLegacyPermissionsTable(resource) : GLOBAL_PERMISSIONS_TABLE;
    // The app's own tables are never permission tables, whatever their names.
    if (isTableOfApp(schema, model)) continue;
    try {
      const ofRecord = older ? { resourceId: id } : inGlobalTable;
      // Access inherited from a parent is not handled here. For a type named "Global" the
      // database can take the current table for the older one: only rows without a resource type are older ones.
      const read = async () => (await db.findMany<StoredGrant>({ model, where: matching(ofRecord), namespace })).filter((row) =>
        row.grantKind !== "relation_inherited" && (!older || row.resourceType == null) && holdsExactly(row, ofRecord));
      const grants = await read();
      // Read after the shares: if the record is there again, they may be those of the new one.
      if (grants.length === 0 || await db.findOne({ model: resource, where: matching({ id }), namespace })) continue;
      const erased = grants.map((grant) => ({ ...inGlobalTable, id: grant.id, principalId: grant.principalId }));
      let cleared = 0, queued = 0;
      // A share given again in the meantime has another time or incarnation, and stays.
      for (const [index, { id, grantedAt, grantIncarnation }] of grants.entries()) {
        // Each part of the shares is removed once its task is stored.
        if (regionId && !older && index === queued) {
          let size = 0;
          do size += JSON.stringify(erased[queued++]).length;
          while (queued < erased.length && size + JSON.stringify(erased[queued]).length <= TASK_CHARACTERS);
          taskIds.push(await enqueuePermissionDirectorySync(db, { operation: ERASE_GRANTS_OPERATION, resource, erasedGrants: erased.slice(index, queued) }, namespace, regionId, { pending: true }));
        }
        cleared += await db.deleteMany({ model, where: matching({ id, grantedAt, ...(grantIncarnation && { grantIncarnation }) }), namespace });
      }
      // A table can keep a share without an error.
      const key = (grant: StoredGrant) => [grant.id, grant.grantedAt?.valueOf(), grant.grantIncarnation].join();
      if (cleared < grants.length && (await read()).some((row) => grants.some((grant) => key(grant) === key(row)))) throw new Error("A share was not removed");
    } catch {
      logWithoutFailing(logger, "warn", "Shares of a deleted record could not be removed", { table: model }, { message: "Permission table warning could not be logged", context: { table: model } });
    }
  }
  return taskIds;
}

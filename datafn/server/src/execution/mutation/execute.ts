/**
 * Mutation execution logic
 */

import type { DatafnSchema, DatafnPlugin } from "../../core-types.js";
import type { Adapter } from "@superfunctions/db";
import { randomUUID } from "crypto";
import { isDeepStrictEqual } from "node:util";
import {
  isRetryableMutationResult,
  replayedRevision,
  receiptMatchesTarget,
  scopeIdempotencyStore,
  withRevisionTarget,
  type IdempotencyStore,
  type MutationResult,
  isLegacyRefusal,
} from "../idempotency.js";
import { type DFQLMutation, buildReplaceRecord } from "./dfql.js";
import { findSystemFieldWrite, normalizeRelationFkRecord, resolveCapabilities } from "@datafn/core";
import {
  applyInactivePropagation,
  applyRelationDeletePolicies,
  commitEventsWriteMayDelete,
  publicReplayErrors,
  logRelationRefusal,
  collectInactivePropagationSeeds,
  executeRelate,
  executeModifyRelation,
  executeUnrelate,
  extractJoinDeltas,
  extractRelationRecordDeltasFromDB,
} from "./relations.js";
import { executeSchemaAwareMerge } from "./merge-decision.js";
import { isConflictError } from "../conflict-error.js";
import {
  isKvMergeContentionError,
  isKvMergeUnsupportedError,
  isKvPartialSave,
  isKvResource,
  isKvValueMerge,
  snapshotKvChange,
  updateKvRecordMerging,
} from "./kv-merge.js";
import {
  executeShare,
  executeUnshare,
  getFailedShareCompensation,
  getPermissionsTable,
  syncDatafnPermissionGrantAfterCommit,
  type FailedShareCompensation,
} from "./share.js";
import { getDatafnMultiRegionRuntimeConfig } from "../../plugins/multi-region.js";
import {
  COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
  commitEventsUnavailable,
  DatafnCommitEventsError,
  ensureCommitEventTables,
  getDatafnCommitEventsConfig,
  commitEventsLogDiagnostics,
  isCommitEventsInvalid,
  isCommitEventsUnavailable,
  supportsCommitEventTransactions,
  canProtectCommitEventDeletes,
  runCommitEventTransaction,
  withCommitEvents,
} from "../commit-events.js";
import {
  NamespaceEraseFenceError,
  prepareNamespaceWriteFence,
  type NamespaceWriteFence,
} from "../../namespace-erase-state.js";
import type { DatafnMultiRegionRuntimeConfig } from "../../plugins/multi-region.js";
import {
  ChangeTrackingService,
  recordChangeWithRetry,
  recordChangesWithRetry,
  recordWriteChangesWithRetry,
  type ChangeEntryInput,
} from "../sync/change-tracking.js";
import {
  captureRaisedRecords,
  captureRevisionSnapshot,
  issuesRevisions,
  readRevisions,
  recordedRevision,
  recordIdMismatch,
  revisionsEnabled,
  tracksRevisions,
  withWriteEvidence,
  type StoredRevision,
} from "../revisions.js";
import {
  applyRelationInheritanceForRelate,
  applyRelationInheritanceForShare,
  applyRelationInheritanceForUnrelate,
  applyRelationInheritanceForUnshare,
  collectRelationInheritanceTargetsForUnrelate,
  enforceRelateConsentForInheritance,
} from "../relations/inheritance.js";
import { evaluateGuard } from "./guards.js";
import { describeError, logWithoutFailing, type DatafnLogger } from "../../logger.js";
import { validateShareableOperationAccess } from "../../validation/authz.js";
import type { SearchProvider } from "../../search-provider.js";
import {
  deferFailedShareCompensation,
  discardPermissionDirectorySync,
  drainPermissionDirectorySync,
  enqueuePermissionDirectorySync,
  enqueuePermissionDirectorySyncDurably,
  ensurePermissionDirectoryOutbox,
  markPermissionDirectorySyncReady,
} from "./permission-directory-outbox.js";

const FAILED_SHARE_COMPENSATION_RESULT = Symbol("failedShareCompensation");
type InternalMutationResult = MutationResult & {
  [FAILED_SHARE_COMPENSATION_RESULT]?: FailedShareCompensation;
};

const SEARCH_UPSERT_OPS = new Set(["insert", "merge", "replace", "trash", "restore", "archive", "unarchive"]);
const SEARCH_READ_ATTEMPTS = 3;
/** How often a transact sends a record again because a newer state was committed meanwhile. */
const SEARCH_REPEAT_LIMIT = 3;
const SEARCH_READS_UNSTABLE = "Search index update skipped after unstable or inconsistent reads";
const SEARCH_UPDATE_FAILED = "Search index update failed (non-fatal)";

export function updatesSearchIndex(mutation: DFQLMutation): boolean {
  return mutation.operation === "delete" || SEARCH_UPSERT_OPS.has(mutation.operation);
}

function declaresRevisionField(schema: DatafnSchema, resource: string): boolean {
  return Boolean(schema.resources.find(({ name }) => name === resource)?.fields?.some(({ name }) => name === "revision"));
}

/** Reads of one record's committed row and revision. */
const storedReads = (db: Adapter, namespace: string, { resource, id }: { resource: string; id: string }) => ({
  record: () => db.findOne<Record<string, unknown>>({
    model: resource, where: [{ field: "id", operator: "eq", value: id }], namespace,
  }),
  revision: async () => (await readRevisions(db, namespace, resource, [id])).get(id),
});

/**
 * Read a record together with its revision, or nothing when the reads stay
 * unstable. `before` is the revision read first; `legacyDeleted` says what a
 * record without a revision row should be, which is unstable when omitted.
 * At the last delivered revision the row can have changed without a raise.
 */
async function readStoredPair(
  read: ReturnType<typeof storedReads>,
  before: StoredRevision | undefined,
  legacyDeleted?: boolean,
  deliveredRevision?: number,
): Promise<{ record: Record<string, unknown> | null; revision: number } | undefined> {
  for (let attempt = 0; attempt < SEARCH_READ_ATTEMPTS; attempt++) {
    // Split writes change the row before raising its revision, so the
    // first read's revision cannot be newer than the sampled row.
    const record = await read.record();
    const after = await read.revision();
    const deleted = before?.deleted ?? legacyDeleted;
    const stable = before?.rev === after?.rev && before?.deleted === after?.deleted;
    const alreadyDelivered = before !== undefined && before.rev === deliveredRevision;
    if (stable && (alreadyDelivered || deleted !== undefined && deleted !== Boolean(record))) {
      return { record, revision: before?.rev ?? 0 };
    }
    before = after;
  }
  return undefined;
}

async function sendSearchUpdate(
  searchProvider: SearchProvider,
  { resource, id }: { resource: string; id: string },
  op: "delete" | "upsert",
  record: Record<string, unknown>,
  revision: number | undefined,
  includeRevisionField: boolean,
  namespace: string,
  regionId: string | undefined,
): Promise<void> {
  await searchProvider.updateIndices({
    resource,
    records: [{
      ...record,
      __ns: namespace,
      ...(regionId ? { __region: regionId } : {}),
      ...(op === "upsert" && revision !== undefined && includeRevisionField &&
        !Object.prototype.hasOwnProperty.call(record, "revision")
        ? { revision }
        : {}),
    }],
    operation: op,
    ...(regionId ? { regionId } : {}),
    ...(revision !== undefined ? { revisions: { [id]: revision } } : {}),
  });
}

async function tryUpdateSearchIndex(
  searchProvider: SearchProvider,
  mutation: DFQLMutation,
  db: Adapter,
  namespace: string,
  snapshot?: ReturnType<typeof captureRevisionSnapshot>,
  hasRevisionField = false,
  logger?: DatafnLogger,
  multiRegionRuntime?: DatafnMultiRegionRuntimeConfig | null,
): Promise<void> {
  let op: "delete" | "upsert" = mutation.operation === "delete" ? "delete" : "upsert";
  if (!updatesSearchIndex(mutation)) return;
  const context = { operation: "search-index-update", resource: mutation.resource };
  const logFallback = { message: "Search index failure could not be logged", context };
  try {
    const { id } = mutation;
    const read = storedReads(db, namespace, mutation);
    let stored = snapshot?.record;
    let revision = snapshot?.revision;
    if (!snapshot) {
      if (op === "upsert") stored = await read.record();
    } else {
      const before = await read.revision();
      // Even a captured pair can be superseded by a commit without a search callback.
      if (stored === undefined || !before || before.rev !== revision || before.deleted === Boolean(stored)) {
        const pair = await readStoredPair(read, before, op === "delete");
        if (!pair) {
          logWithoutFailing(logger, "warn", SEARCH_READS_UNSTABLE, context, logFallback);
          return;
        }
        ({ record: stored, revision } = pair);
        op = stored ? "upsert" : "delete";
      }
    }
    const record = stored ?? (snapshot ? { id } : { id, ...mutation.record });
    await sendSearchUpdate(
      searchProvider, mutation, op, record, revision, !hasRevisionField, namespace, multiRegionRuntime?.regionId,
    );
  } catch (error) {
    logWithoutFailing(logger, "error", SEARCH_UPDATE_FAILED, { ...context, error: describeError(error) }, logFallback);
  }
}

/** A record a transact step stored, and whether the write raised its revision. */
export interface SearchTarget {
  resource: string;
  id: string;
  raised: boolean;
}

/**
 * Send the committed state of a record a transact wrote. Single edits may carry
 * no revision, so this update can arrive after a newer one: read again after
 * each delivery and repeat it while a newer state was committed. A write that
 * could not raise its revision goes without one, as the provider would drop it
 * under the revision before it. A failure is logged, never thrown.
 */
export async function settleSearchIndex(
  searchProvider: SearchProvider,
  target: SearchTarget,
  schema: DatafnSchema,
  db: Adapter,
  namespace: string,
  logger?: DatafnLogger,
  multiRegionRuntime?: DatafnMultiRegionRuntimeConfig | null,
): Promise<void> {
  const { resource, id } = target;
  // Revisions order deliveries even when the API does not issue them.
  const versioned = target.raised && tracksRevisions(resource, schema);
  const includeRevisionField = revisionsEnabled(schema) && !declaresRevisionField(schema, resource);
  const context = { operation: "search-index-update", resource, id };
  const logFallback = { message: "Search index failure could not be logged", context };
  const read = storedReads(db, namespace, target);
  try {
    let sent: { record: Record<string, unknown> | null; revision?: number } | undefined;
    let sendWithoutRevision = !versioned;
    for (let repeats = 0; ; repeats++) {
      const state: typeof sent = versioned
        ? await readStoredPair(read, await read.revision(), undefined, sent?.revision)
        : { record: await read.record() };
      const record = state?.record ? { ...state.record } : null;
      const sameRevision = state?.revision === sent?.revision;
      if (state && sent && (versioned && state.revision! < sent.revision! ||
          sameRevision && isDeepStrictEqual(record, sent.record))) return;
      if (!state || repeats > SEARCH_REPEAT_LIMIT) {
        const message = state ? "Search index may be behind: the record kept changing" : SEARCH_READS_UNSTABLE;
        logWithoutFailing(logger, "warn", message, context, logFallback);
        return;
      }
      const { revision } = state;
      sendWithoutRevision ||= sameRevision;
      // Keep the observed revision for comparison even when sending without it.
      sent = { record, revision };
      await sendSearchUpdate(
        searchProvider, target, record ? "upsert" : "delete", record ?? { id }, sendWithoutRevision ? undefined : revision,
        includeRevisionField, namespace, multiRegionRuntime?.regionId,
      );
    }
  } catch (error) {
    logWithoutFailing(logger, "error", SEARCH_UPDATE_FAILED, { ...context, error: describeError(error) }, logFallback);
  }
}

function hasSimpleCapability(
  resolvedCapabilities: unknown[],
  capability: "timestamps" | "audit" | "trash" | "archivable",
): boolean {
  return resolvedCapabilities.some((entry) => entry === capability);
}

function resolveCapabilitiesForResource(
  schema: DatafnSchema,
  resourceName: string,
): unknown[] {
  const resource = schema.resources.find((r) => r.name === resourceName);
  if (!resource) return [];
  return resolveCapabilities(
    schema.capabilities as any,
    resource.capabilities as any,
  );
}

export function stripReadonlyCapabilityFields(
  record: Record<string, unknown>,
  resolvedCapabilities: unknown[],
): Record<string, unknown> {
  const stripped = { ...record };

  if (hasSimpleCapability(resolvedCapabilities, "timestamps")) {
    delete stripped.createdAt;
    delete stripped.updatedAt;
  }
  if (hasSimpleCapability(resolvedCapabilities, "audit")) {
    delete stripped.createdBy;
    delete stripped.updatedBy;
  }
  if (hasSimpleCapability(resolvedCapabilities, "trash")) {
    delete stripped.trashedAt;
    delete stripped.trashedBy;
  }

  return stripped;
}

function injectCapabilityFieldsOnInsert(
  record: Record<string, unknown>,
  resolvedCapabilities: unknown[],
  actorId?: string,
): Record<string, unknown> {
  const next = { ...record };
  const now = Date.now();

  if (hasSimpleCapability(resolvedCapabilities, "timestamps")) {
    next.createdAt = now;
    next.updatedAt = now;
  }
  if (hasSimpleCapability(resolvedCapabilities, "audit")) {
    next.createdBy = actorId ?? null;
    next.updatedBy = actorId ?? null;
  }

  return next;
}

function injectCapabilityFieldsOnUpdate(
  record: Record<string, unknown>,
  resolvedCapabilities: unknown[],
  actorId?: string,
): Record<string, unknown> {
  const next = { ...record };

  if (hasSimpleCapability(resolvedCapabilities, "timestamps")) {
    next.updatedAt = Date.now();
  }
  if (hasSimpleCapability(resolvedCapabilities, "audit")) {
    next.updatedBy = actorId ?? null;
  }

  return next;
}

function hasTrashCapability(resolvedCapabilities: unknown[]): boolean {
  return resolvedCapabilities.some((entry) => entry === "trash");
}

function hasArchivableCapability(resolvedCapabilities: unknown[]): boolean {
  return resolvedCapabilities.some((entry) => entry === "archivable");
}

function hasShareableCapability(resolvedCapabilities: unknown[]): boolean {
  return resolvedCapabilities.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      "shareable" in (entry as Record<string, unknown>),
  );
}

/**
 * REL-011 / DI-002: Core operation execution (operation switch + change tracking).
 * Called within a transaction from the guarded path, or directly from the main path.
 * Does NOT include idempotency check/set, guard evaluation, or search index updates.
 */
async function executeMutationCore(
  mutation: DFQLMutation,
  db: Adapter,
  schema: DatafnSchema,
  namespace: string,
  effectiveMutationId: string,
  changeTracking: ChangeTrackingService,
  actorId?: string,
  logger?: DatafnLogger,
  multiRegionRuntime?: DatafnMultiRegionRuntimeConfig | null,
  inTransaction = false,
  captureSearchWrites?: () => void,
): Promise<MutationResult> {
  const resolvedCapabilities = resolveCapabilitiesForResource(schema, mutation.resource);
  let opResult:
    | { ok: true }
    | { ok: false; code: string; message: string; path: string; retryable?: boolean };
  let resolvedRecord: Record<string, unknown> | undefined;
  let changeOverride:
    | {
        resource: string;
        id: string;
        op: "upsert" | "delete";
        record: Record<string, unknown> | null;
      }
    | undefined;
  let additionalChanges: Array<{
    resource: string;
    id: string;
    op: "merge" | "delete";
    record: Record<string, unknown> | null;
  }> = [];
  // EXE-008: flag to skip change tracking when deleting a non-existent record
  let skipChangeTracking = false;
  let failedShareCompensation: FailedShareCompensation | null = null;

  if (
    (mutation.operation === "insert" || mutation.operation === "merge" || mutation.operation === "replace") &&
    mutation.record
  ) {
    const systemField = findSystemFieldWrite(schema.relations, mutation.resource, mutation.record);
    if (systemField) {
      return {
        ok: false,
        mutationId: effectiveMutationId,
        affectedIds: [],
        errors: [{
          code: "DFQL_INVALID",
          message: `Field is read-only: ${systemField} on ${mutation.resource}`,
          path: `record.${systemField}`,
          retryable: false,
        }],
        deduped: false,
      };
    }
    if (recordIdMismatch(schema, mutation)) {
      return {
        ok: false,
        mutationId: effectiveMutationId,
        affectedIds: [],
        errors: [{
          code: "DFQL_INVALID",
          message: `Invalid DFQL: record.id must equal the mutation id on ${mutation.resource}`,
          path: "record.id",
          retryable: false,
        }],
        deduped: false,
      };
    }
  }

  try {
    switch (mutation.operation) {
      case "insert":
        try {
          const strippedRecord = stripReadonlyCapabilityFields(
            normalizeRelationFkRecord(schema, mutation.resource, mutation.record || {}),
            resolvedCapabilities,
          );
          const insertRecord = injectCapabilityFieldsOnInsert(
            strippedRecord,
            resolvedCapabilities,
            actorId,
          );
          await db.create({
            model: mutation.resource,
            data: isKvResource(mutation.resource) ? { ...insertRecord, id: mutation.id } : { id: mutation.id, ...insertRecord },
            namespace,
          });
          resolvedRecord = insertRecord;
          additionalChanges.push(...await applyInactivePropagation(
            db,
            schema,
            [{ resource: mutation.resource, id: mutation.id }],
            namespace,
          ));
          opResult = { ok: true };
        } catch (error: any) {
          // EXE-010: Log original error for observability
          logger?.error("Mutation insert failed", { error: String(error), operation: "insert", resource: mutation.resource });
          if (isConflictError(error)) {
            opResult = { ok: false, code: "CONFLICT", message: "Record already exists", path: "id" };
          } else {
            opResult = { ok: false, code: "INTERNAL", message: "Internal error", path: "$" };
          }
        }
        break;

      case "merge":
        {
          const strippedRecord = stripReadonlyCapabilityFields(
            normalizeRelationFkRecord(schema, mutation.resource, mutation.record || {}),
            resolvedCapabilities,
          );
          const updateData = injectCapabilityFieldsOnUpdate(
            strippedRecord,
            resolvedCapabilities,
            actorId,
          );
          const strictUpdateNotFound =
            db.capabilities?.operations?.strictUpdateNotFound === true;
          const kvValueMerge = isKvValueMerge(mutation);
          const createData = kvValueMerge
            ? updateData
            : injectCapabilityFieldsOnInsert(strippedRecord, resolvedCapabilities, actorId);
          // The complete stored KV record written by a KV value merge, which
          // the change record must carry so a pull never applies a bare patch.
          let kvMergedData: Record<string, unknown> | undefined;
          const mergeResult = await executeSchemaAwareMerge({
            schema,
            resource: mutation.resource,
            id: mutation.id,
            delta: createData,
            update: async () => {
              if (kvValueMerge) {
                kvMergedData = await updateKvRecordMerging({
                  db,
                  resource: mutation.resource,
                  id: mutation.id,
                  namespace,
                  data: updateData,
                  inTransaction,
                  directPartialSave: isKvPartialSave(updateData, mutation.mutationId),
                });
                return;
              }
              const updated = await db.update({
                model: mutation.resource,
                where: [{ field: "id", operator: "eq", value: mutation.id }],
                data: updateData,
                namespace,
              });
              if (strictUpdateNotFound && updated === undefined) {
                throw { name: "NotFoundError", message: "Record not found after update" };
              }
            },
            create: async (record) => {
              await db.create({
                model: mutation.resource,
                data: record,
                namespace,
              });
            },
            ...(strictUpdateNotFound
              ? {}
              : {
                  findOne: async () =>
                    db.findOne({
                      model: mutation.resource,
                      where: [{ field: "id", operator: "eq", value: mutation.id }],
                      namespace,
                    }),
                }),
          });

          if (mergeResult.ok) {
            resolvedRecord =
              mergeResult.mode === "create" ? createData : kvMergedData ?? updateData;
            additionalChanges.push(...await applyInactivePropagation(
              db,
              schema,
              [{ resource: mutation.resource, id: mutation.id }],
              namespace,
            ));
            opResult = { ok: true };
          } else {
            if (mergeResult.code === "INTERNAL") {
              logger?.error("Mutation merge failed", {
                error: String(mergeResult.error),
                operation: "merge",
                resource: mutation.resource,
              });
            }
            opResult = isKvMergeUnsupportedError(mergeResult.error)
              ? {
                  ok: false,
                  code: "DFQL_UNSUPPORTED",
                  message: (mergeResult.error as Error).message,
                  path: "record.value",
                }
              : {
                  ok: false,
                  code: mergeResult.code,
                  message: mergeResult.message,
                  path: mergeResult.path,
                  // A KV merge that gave up under contention wrote nothing;
                  // the same mutation can succeed when retried.
                  retryable: isKvMergeContentionError(mergeResult.error),
                };
          }
        }
        break;

      case "replace":
        try {
          const existing = await db.findOne({
            model: mutation.resource,
            where: [{ field: "id", operator: "eq", value: mutation.id }],
            namespace,
          });
          if (!existing) {
            opResult = { ok: false, code: "NOT_FOUND", message: `Record not found: ${mutation.id}`, path: "id" };
            break;
          }
          const strippedRecord = stripReadonlyCapabilityFields(
            normalizeRelationFkRecord(schema, mutation.resource, mutation.record || {}),
            resolvedCapabilities,
          );
          const updateRecord = injectCapabilityFieldsOnUpdate(
            strippedRecord,
            resolvedCapabilities,
            actorId,
          );
          const buildResult = buildReplaceRecord(
            schema,
            mutation.resource,
            existing,
            updateRecord,
            resolvedCapabilities,
          );
          if (!buildResult.ok) {
            opResult = { ok: false, code: buildResult.code, message: buildResult.message, path: buildResult.path };
            break;
          }
          await db.update({
            model: mutation.resource,
            where: [{ field: "id", operator: "eq", value: mutation.id }],
            data: buildResult.record,
            namespace,
          });
          resolvedRecord = buildResult.record;
          additionalChanges.push(...await applyInactivePropagation(
            db,
            schema,
            [{ resource: mutation.resource, id: mutation.id }],
            namespace,
          ));
          opResult = { ok: true };
        } catch (e: any) {
          // EXE-010: Log original error for observability
          logger?.error("Mutation replace failed", { error: String(e), operation: "replace", resource: mutation.resource });
          opResult = { ok: false, code: "INTERNAL", message: "Internal error", path: "$" };
        }
        break;

      case "delete": {
        // EXE-008: Check existence before change tracking (delete of non-existent is idempotent)
        const existingForDelete = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });
        if (!existingForDelete) {
          // Record didn't exist — skip change tracking (no-op delete)
          skipChangeTracking = true;
        } else {
          // Relation policies must run before the parent disappears. In
          // particular, a restrict result must leave the parent intact.
          const relationPolicyResult = await applyRelationDeletePolicies(
            db,
            schema,
            mutation.resource,
            mutation.id,
            namespace,
          );
          if (!relationPolicyResult.ok) {
            // The restricted row's identity goes to the server's logs only, and a
            // failing logger cannot change the refusal.
            logRelationRefusal(
              logger,
              "Mutation delete refused by a relation policy",
              { operation: "delete", resource: mutation.resource, code: relationPolicyResult.code },
              relationPolicyResult,
            );
            opResult = {
              ok: false,
              code: relationPolicyResult.code,
              message: relationPolicyResult.message,
              path: relationPolicyResult.path,
            };
            break;
          }
          await db.delete({
            model: mutation.resource,
            where: [{ field: "id", operator: "eq", value: mutation.id }],
            namespace,
          });
          additionalChanges = [
            ...relationPolicyResult.changes,
            ...await applyInactivePropagation(
              db,
              schema,
              relationPolicyResult.changes
                .filter((change) => change.op === "merge")
                .map((change) => ({ resource: change.resource, id: change.id })),
              namespace,
            ),
          ];
        }
        if (hasShareableCapability(resolvedCapabilities)) {
          const permissionRows = await db.findMany({
            model: getPermissionsTable(mutation.resource),
            where: [{ field: "resourceId", operator: "eq", value: mutation.id }],
            namespace,
          });
          for (const permissionRow of permissionRows) {
            await db.delete({
              model: getPermissionsTable(mutation.resource),
              where: [{ field: "id", operator: "eq", value: permissionRow.id }],
              namespace,
            });
          }
        }
        opResult = { ok: true };
        break;
      }

      case "trash": {
        if (!hasTrashCapability(resolvedCapabilities)) {
          opResult = {
            ok: false,
            code: "DFQL_UNSUPPORTED",
            message: "Unsupported DFQL feature: mutation.operation.trash",
            path: "operation",
          };
          break;
        }

        const existing = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });

        if (!existing) {
          opResult = { ok: false, code: "NOT_FOUND", message: `Record not found: ${mutation.id}`, path: "id" };
          break;
        }

        const trashPayload = injectCapabilityFieldsOnUpdate(
          { trashedAt: Date.now(), trashedBy: actorId ?? null },
          resolvedCapabilities,
          actorId,
        );

        await db.update({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          data: trashPayload,
          namespace,
        });

        const updated = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });
        resolvedRecord = (updated as Record<string, unknown> | null) ?? {
          id: mutation.id,
          ...existing,
          ...trashPayload,
        };
        additionalChanges.push(...await applyInactivePropagation(
          db,
          schema,
          [{ resource: mutation.resource, id: mutation.id }],
          namespace,
        ));
        opResult = { ok: true };
        break;
      }

      case "restore": {
        if (!hasTrashCapability(resolvedCapabilities)) {
          opResult = {
            ok: false,
            code: "DFQL_UNSUPPORTED",
            message: "Unsupported DFQL feature: mutation.operation.restore",
            path: "operation",
          };
          break;
        }

        const existing = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });

        if (!existing) {
          opResult = { ok: false, code: "NOT_FOUND", message: `Record not found: ${mutation.id}`, path: "id" };
          break;
        }

        const existingRecord = existing as Record<string, unknown>;
        const isCurrentlyTrashed =
          existingRecord.trashedAt !== null && existingRecord.trashedAt !== undefined;

        if (!isCurrentlyTrashed) {
          skipChangeTracking = true;
          opResult = { ok: true };
          break;
        }

        const restorePayload = injectCapabilityFieldsOnUpdate(
          { trashedAt: null, trashedBy: null },
          resolvedCapabilities,
          actorId,
        );

        await db.update({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          data: restorePayload,
          namespace,
        });

        const updated = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });
        resolvedRecord = (updated as Record<string, unknown> | null) ?? {
          id: mutation.id,
          ...existingRecord,
          ...restorePayload,
        };
        additionalChanges.push(...await applyInactivePropagation(
          db,
          schema,
          [{ resource: mutation.resource, id: mutation.id }],
          namespace,
        ));
        opResult = { ok: true };
        break;
      }

      case "archive": {
        if (!hasArchivableCapability(resolvedCapabilities)) {
          opResult = {
            ok: false,
            code: "DFQL_UNSUPPORTED",
            message: "Unsupported DFQL feature: mutation.operation.archive",
            path: "operation",
          };
          break;
        }

        const existing = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });

        if (!existing) {
          opResult = { ok: false, code: "NOT_FOUND", message: `Record not found: ${mutation.id}`, path: "id" };
          break;
        }

        const archivePayload = injectCapabilityFieldsOnUpdate(
          { isArchived: true },
          resolvedCapabilities,
          actorId,
        );

        await db.update({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          data: archivePayload,
          namespace,
        });

        const updated = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });
        resolvedRecord = (updated as Record<string, unknown> | null) ?? {
          id: mutation.id,
          ...(existing as Record<string, unknown>),
          ...archivePayload,
        };
        additionalChanges.push(...await applyInactivePropagation(
          db,
          schema,
          [{ resource: mutation.resource, id: mutation.id }],
          namespace,
        ));
        opResult = { ok: true };
        break;
      }

      case "unarchive": {
        if (!hasArchivableCapability(resolvedCapabilities)) {
          opResult = {
            ok: false,
            code: "DFQL_UNSUPPORTED",
            message: "Unsupported DFQL feature: mutation.operation.unarchive",
            path: "operation",
          };
          break;
        }

        const existing = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });

        if (!existing) {
          opResult = { ok: false, code: "NOT_FOUND", message: `Record not found: ${mutation.id}`, path: "id" };
          break;
        }

        const unarchivePayload = injectCapabilityFieldsOnUpdate(
          { isArchived: false },
          resolvedCapabilities,
          actorId,
        );

        await db.update({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          data: unarchivePayload,
          namespace,
        });

        const updated = await db.findOne({
          model: mutation.resource,
          where: [{ field: "id", operator: "eq", value: mutation.id }],
          namespace,
        });
        resolvedRecord = (updated as Record<string, unknown> | null) ?? {
          id: mutation.id,
          ...(existing as Record<string, unknown>),
          ...unarchivePayload,
        };
        additionalChanges.push(...await applyInactivePropagation(
          db,
          schema,
          [{ resource: mutation.resource, id: mutation.id }],
          namespace,
        ));
        opResult = { ok: true };
        break;
      }

      case "share": {
        const shareResult = await executeShare(
          db,
          mutation as any,
          resolvedCapabilities,
          namespace,
          actorId,
          logger,
          multiRegionRuntime,
        );
        if (!shareResult.ok) {
          opResult = {
            ok: false,
            code: shareResult.code,
            message: shareResult.message,
            path: shareResult.path,
          };
          break;
        }
        changeOverride = {
          resource: getPermissionsTable(mutation.resource),
          id: String(shareResult.permissionRecord.id),
          op: "upsert",
          record: shareResult.permissionRecord,
        };
        const inheritanceShareResult = await applyRelationInheritanceForShare({
          db,
          schema,
          namespace,
          actorId,
          parentResource: mutation.resource,
          parentId:
            typeof shareResult.permissionRecord.resourceId === "string"
              ? shareResult.permissionRecord.resourceId
              : null,
          principalId: String(shareResult.permissionRecord.principalId ?? ""),
          level:
            (shareResult.permissionRecord.level as "viewer" | "editor" | "owner") ??
            "viewer",
        });
        if (!inheritanceShareResult.ok) {
          opResult = inheritanceShareResult;
          break;
        }
        opResult = { ok: true };
        break;
      }

      case "unshare": {
        const unshareResult = await executeUnshare(
          db,
          mutation as any,
          resolvedCapabilities,
          namespace,
          actorId,
          logger,
          multiRegionRuntime,
        );
        if (!unshareResult.ok) {
          opResult = {
            ok: false,
            code: unshareResult.code,
            message: unshareResult.message,
            path: unshareResult.path,
          };
          break;
        }
        if (!unshareResult.deleted) {
          skipChangeTracking = true;
        } else {
          const inheritanceUnsharePrincipal =
            mutation.shareWith?.principalId ??
            (mutation.shareWith?.userId
              ? (String(mutation.shareWith.userId).includes(":")
                ? String(mutation.shareWith.userId)
                : `user:${mutation.shareWith.userId}`)
              : undefined);
          if (typeof inheritanceUnsharePrincipal === "string") {
            const inheritanceUnshareResult = await applyRelationInheritanceForUnshare({
              db,
              schema,
              namespace,
              parentResource: mutation.resource,
              parentId: mutation.scope === "resource" ? null : mutation.id,
              principalId: inheritanceUnsharePrincipal,
            });
            if (!inheritanceUnshareResult.ok) {
              opResult = inheritanceUnshareResult;
              break;
            }
          }
          changeOverride = {
            resource: getPermissionsTable(mutation.resource),
            id: unshareResult.changeId,
            op: "delete",
            record: null,
          };
        }
        opResult = { ok: true };
        break;
      }

      case "relate":
        try {
          const consentResult = await enforceRelateConsentForInheritance({
            schema,
            db,
            namespace,
            mutation,
          });
          if (!consentResult.ok) {
            opResult = consentResult;
            break;
          }

          opResult = await executeRelate(db, schema, mutation, namespace, actorId);
          if (opResult.ok) {
            const inheritanceRelateResult = await applyRelationInheritanceForRelate({
              db,
              schema,
              namespace,
              actorId,
              mutation,
            });
            if (!inheritanceRelateResult.ok) {
              opResult = inheritanceRelateResult;
            }
          }
          if (opResult.ok) {
            additionalChanges.push(...await applyInactivePropagation(
              db,
              schema,
              collectInactivePropagationSeeds(mutation, schema),
              namespace,
            ));
          }
        } catch (e: any) {
          // EXE-010: Log original error for observability
          logger?.error("Mutation relate failed", { error: String(e), operation: "relate", resource: mutation.resource });
          opResult = { ok: false, code: "INTERNAL", message: "Internal error", path: "$" };
        }
        break;

      case "modifyRelation":
        try {
          opResult = await executeModifyRelation(db, schema, mutation, namespace, actorId);
          if (opResult.ok) {
            additionalChanges.push(...await applyInactivePropagation(
              db,
              schema,
              collectInactivePropagationSeeds(mutation, schema),
              namespace,
            ));
          }
        } catch (e: any) {
          // EXE-010: Log original error for observability
          logger?.error("Mutation modifyRelation failed", { error: String(e), operation: "modifyRelation", resource: mutation.resource });
          opResult = { ok: false, code: "INTERNAL", message: "Internal error", path: "$" };
        }
        break;

      case "unrelate":
        try {
          const unrelateTargets = await collectRelationInheritanceTargetsForUnrelate({
            db,
            schema,
            namespace,
            mutation,
          });
          opResult = await executeUnrelate(db, schema, mutation, namespace);
          if (opResult.ok) {
            const inheritanceUnrelateResult = await applyRelationInheritanceForUnrelate({
              db,
              schema,
              namespace,
              mutation,
              targets: unrelateTargets,
            });
            if (!inheritanceUnrelateResult.ok) {
              opResult = inheritanceUnrelateResult;
            }
          }
          if (opResult.ok) {
            additionalChanges.push(...await applyInactivePropagation(
              db,
              schema,
              collectInactivePropagationSeeds(mutation, schema),
              namespace,
            ));
          }
        } catch (e: any) {
          // DATA-54: an unrelate deletes join rows; a commit-event failure
          // on a watched one goes to the transaction's handler, as on a delete.
          if (e instanceof DatafnCommitEventsError) throw e;
          // EXE-010: Log original error for observability
          logger?.error("Mutation unrelate failed", { error: String(e), operation: "unrelate", resource: mutation.resource });
          opResult = { ok: false, code: "INTERNAL", message: "Internal error", path: "$" };
        }
        break;

      default:
        opResult = {
          ok: false,
          code: "DFQL_UNSUPPORTED",
          message: `Unsupported DFQL feature: mutation.operation.${(mutation as any).operation}`,
          path: "operation",
        };
    }
  } catch (error: any) {
    // DATA-54: a commit-event refusal inside the write (a cascade the
    // database would finish without events, say) or an unavailable fence
    // goes to the transaction's handler, which reports its message and
    // retryable flag and does not store it.
    if (isCommitEventsInvalid(error) || isCommitEventsUnavailable(error)) throw error;
    if (mutation.operation === "share") {
      failedShareCompensation = getFailedShareCompensation(error);
    }
    logger?.error("Unexpected mutation error", {
      error: String(error),
      operation: (mutation as any).operation,
      resource: mutation.resource,
    });
    opResult = { ok: false, code: "INTERNAL", message: "Internal error", path: "$" };
  }

  // Change tracking consumes the write evidence and can throw after a row
  // has been stored. Capture the records before either can happen.
  captureSearchWrites?.();
  const result: MutationResult = opResult.ok
    ? { ok: true, mutationId: effectiveMutationId, affectedIds: [mutation.id], errors: [], deduped: false }
    : {
        ok: false,
        mutationId: effectiveMutationId,
        affectedIds: [],
        errors: [{
          code: opResult.code,
          message: opResult.message,
          path: opResult.path,
          retryable: opResult.retryable === true,
        }],
        deduped: false,
      };
  if (failedShareCompensation) {
    Object.defineProperty(result, FAILED_SHARE_COMPENSATION_RESULT, {
      value: failedShareCompensation,
    });
  }

  // REL-011: Record change tracking using the provided changeTracking instance
  // (which uses the same db adapter as the operation — ensures atomicity when in a transaction)
  // DATA-41: the change entries recorded for this mutation, which carry the
  // revisions they raised.
  let recordedEntries: ChangeEntryInput[] = [];
  if (opResult.ok && !skipChangeTracking) {
    try {
      const isRelationMutation =
        mutation.operation === "relate" ||
        mutation.operation === "modifyRelation" ||
        mutation.operation === "unrelate";

      if (isRelationMutation) {
        const recordDeltas = await extractRelationRecordDeltasFromDB(db, mutation, schema, namespace);
        const joinDeltas = extractJoinDeltas(mutation, schema);
        const deltaByRecord = new Map<string, typeof recordDeltas[number] | typeof joinDeltas[number] | typeof additionalChanges[number]>();
        for (const delta of [...recordDeltas, ...joinDeltas, ...additionalChanges]) {
          deltaByRecord.set(`${delta.resource}:${delta.id}`, delta);
        }
        const allDeltas = [...deltaByRecord.values()];
        if (allDeltas.length > 0) {
          const seqs = await sequencedOrRaised(changeTracking, allDeltas, () =>
            changeTracking.getNextServerSeqBatch(allDeltas.length), logger);
          const entries = allDeltas.map((delta, i) => ({
            serverSeq: seqs[i],
            resource: delta.resource,
            id: delta.id,
            op: delta.op,
            record: delta.record,
          }));
          await recordChangesWithRetry(changeTracking, entries, 2, logger);
          recordedEntries = entries;
        }
      } else {
        const changeOp: ChangeEntryInput["op"] = changeOverride
          ? changeOverride.op
          : mutation.operation === "delete" ? "delete" :
            mutation.operation === "insert" ? "insert" :
            mutation.operation === "trash" ? "merge" :
            mutation.operation === "restore" ? "merge" :
            mutation.operation === "archive" ? "merge" :
            mutation.operation === "unarchive" ? "merge" :
            mutation.operation === "merge" ? "merge" :
            "replace";
        const changeRecord = changeOverride
          ? changeOverride.record
          : mutation.operation === "delete"
            ? null
            : mutation.operation === "replace" && resolvedRecord !== undefined
              ? { id: mutation.id, ...resolvedRecord }
              : { id: mutation.id, ...(resolvedRecord || mutation.record || {}) };
        const primaryChange: Omit<ChangeEntryInput, "serverSeq"> = {
          resource: changeOverride?.resource ?? mutation.resource,
          id: changeOverride?.id ?? mutation.id,
          op: changeOp,
          record: changeRecord,
        };
        const allChanges = [
          primaryChange,
          ...additionalChanges,
        ];
        // DATA-8: a change on a KV record records the record's stored state,
        // read only after its serverSeq is allocated (after this request's
        // write), so the record's latest change reflects its stored state.
        const snapshotPrimaryKvChange = async () => {
          if (!isKvResource(primaryChange.resource)) return;
          const snapshot = await snapshotKvChange({
            db,
            id: primaryChange.id,
            namespace,
            op: primaryChange.op,
            record: primaryChange.record,
          });
          primaryChange.op = snapshot.op;
          primaryChange.record = snapshot.record;
        };
        if (allChanges.length > 1) {
          const seqs = await sequencedOrRaised(changeTracking, allChanges, () =>
            changeTracking.getNextServerSeqBatch(allChanges.length), logger);
          await snapshotPrimaryKvChange();
          recordedEntries = allChanges.map((change, i) => ({
            serverSeq: seqs[i],
            resource: change.resource,
            id: change.id,
            op: change.op,
            record: change.record,
          }));
          await recordChangesWithRetry(changeTracking, recordedEntries, 2, logger);
        } else {
          const serverSeq = await sequencedOrRaised(changeTracking, allChanges, () =>
            changeTracking.getNextServerSeq(), logger);
          await snapshotPrimaryKvChange();
          // FIX-REL-002: Use shared retry helper for change-tracking parity with push path
          const entry: ChangeEntryInput = { serverSeq, ...primaryChange };
          await recordChangeWithRetry(changeTracking, entry, 2, logger);
          recordedEntries = [entry];
        }
      }
    } catch (error) {
      logger?.error("Change tracking failed", { error: String(error), operation: "changeTracking", resource: mutation.resource });
      throw error;
    }
    const rev = recordedRevision(recordedEntries, mutation.resource, mutation.id);
    if (rev !== undefined && issuesRevisions(schema, mutation.resource)) {
      result.rev = rev;
    }
  }

  return result;
}

/**
 * DATA-41: allocates the sequences of a write's changes. Outside a
 * transaction the write has committed, so when allocation fails the records
 * its changes name still raise their revisions (with their own retries)
 * before the failure is reported; no change row is recorded for them.
 */
async function sequencedOrRaised<T>(
  changeTracking: ChangeTrackingService,
  changes: ReadonlyArray<Omit<ChangeEntryInput, "serverSeq">>,
  allocate: () => Promise<T>,
  logger: DatafnLogger | undefined,
): Promise<T> {
  try {
    return await allocate();
  } catch (error) {
    if (!changeTracking.inTransaction) {
      const entries = changes.map((change) => ({ ...change, serverSeq: 0 }));
      await recordWriteChangesWithRetry(changeTracking, entries, undefined, 2, logger, { record: new Set() })
        .catch((raiseError) => logger?.error("Revision assignment failed after a sequence failure", { error: String(raiseError) }));
    }
    throw error;
  }
}

/**
 * Execute a single mutation
 */
export async function executeMutation(
  mutation: DFQLMutation,
  schema: DatafnSchema,
  db: Adapter,
  idempotencyStore: IdempotencyStore,
  changeTracking: ChangeTrackingService,
  plugins: DatafnPlugin[] = [],
  namespace: string,
  actorId?: string,
  logger?: DatafnLogger,
  searchProvider?: SearchProvider,
  insideTransaction = false,
  deferPermissionDirectorySync?: (
    sync: (committedDb: Adapter) => Promise<void>,
  ) => void,
  prequeuedPermissionDirectoryTaskId?: string,
  scopedKv = false,
  deferSearchUpdate?: (target: SearchTarget) => void,
): Promise<MutationResult> {
  // DFN-01: idempotency records belong to the request's namespace and actor.
  idempotencyStore = scopeIdempotencyStore(idempotencyStore, { namespace, actorId });
  const multiRegionRuntime = getDatafnMultiRegionRuntimeConfig(plugins);
  // DATA-54: commit events installed by the host, if any.
  const commitEvents = getDatafnCommitEventsConfig(plugins);
  const captureDeletes = !!commitEvents && commitEventsWriteMayDelete(schema, commitEvents, mutation);
  const useCommitEventFence = !!commitEvents && canProtectCommitEventDeletes(db) &&
    (mutation.operation !== "unrelate" || captureDeletes);
  const versionSearchWrites = searchProvider && !insideTransaction && updatesSearchIndex(mutation) &&
    revisionsEnabled(schema) && tracksRevisions(mutation.resource, schema);
  const hasSearchRevisionField = Boolean(versionSearchWrites && declaresRevisionField(schema, mutation.resource));
  let searchSnapshot: ReturnType<typeof captureRevisionSnapshot> | undefined;
  let writtenRecords = new Set<string>();
  let raisedRecords: ReadonlySet<string> = writtenRecords;
  const trackWrite = (adapter: Adapter, inTransaction: boolean) => {
    const evidence: NonNullable<Parameters<typeof withWriteEvidence>[2]> = [];
    const writeDb = withWriteEvidence(adapter, inTransaction, evidence);
    writtenRecords = new Set();
    raisedRecords = captureRaisedRecords(writeDb);
    const captureSearchWrites = deferSearchUpdate && (() => {
      for (const { key, state } of evidence) if (state !== "missed") writtenRecords.add(key);
    });
    if (versionSearchWrites) {
      searchSnapshot = captureRevisionSnapshot(writeDb, mutation.resource, mutation.id);
    }
    return { writeDb, captureSearchWrites };
  };
  // The mutation's own record and those it wrote through relations, but no
  // join rows or internal tables.
  const deferSearchUpdates = () => {
    for (const key of writtenRecords) {
      const [resource, id] = JSON.parse(key) as [string, string];
      const isTarget = resource === mutation.resource && id === mutation.id;
      if (isTarget || (tracksRevisions(resource, schema) && schema.resources.some(({ name }) => name === resource))) {
        deferSearchUpdate?.({ resource, id, raised: raisedRecords.has(key) });
      }
    }
  };
  const updateSearchAfterCommit = async () => {
    if (searchProvider && !insideTransaction) {
      await tryUpdateSearchIndex(
        searchProvider, mutation, db, namespace, searchSnapshot, hasSearchRevisionField, logger, multiRegionRuntime,
      );
    }
  };
  let permissionDirectoryTaskId: string | null =
    prequeuedPermissionDirectoryTaskId ?? null;
  let permissionDirectoryTaskPending = Boolean(
    prequeuedPermissionDirectoryTaskId,
  );
  const needsPermissionDirectoryOutbox = Boolean(
    multiRegionRuntime &&
    (mutation.operation === "share" || mutation.operation === "unshare"),
  );
  const shouldQueuePermissionDirectorySync = Boolean(
    multiRegionRuntime && mutation.operation === "share",
  );
  const queuePermissionDirectorySync = async (
    targetDb: Adapter,
    pending = false,
  ) => {
    if (!needsPermissionDirectoryOutbox || permissionDirectoryTaskId) return;
    permissionDirectoryTaskId = await enqueuePermissionDirectorySync(
      targetDb,
      mutation,
      namespace,
      multiRegionRuntime!.regionId,
      { pending },
    );
    permissionDirectoryTaskPending = pending;
  };
  const releasePermissionDirectoryTask = async () => {
    if (!permissionDirectoryTaskId || !permissionDirectoryTaskPending) return;
    try {
      const release = await markPermissionDirectorySyncReady(
        db,
        permissionDirectoryTaskId,
      );
      if (release === "ownership-lost") {
        permissionDirectoryTaskId = null;
      }
      permissionDirectoryTaskPending = false;
    } catch (error) {
      // The pre-commit lease keeps the task durable and makes it eligible for
      // recovery after expiry even when this best-effort release fails.
      logger?.error("Permission directory task release deferred", {
        error: String(error),
        operation: mutation.operation,
        resource: mutation.resource,
        taskId: permissionDirectoryTaskId,
      });
    }
  };
  const syncPermissionDirectoryAfterCommit = async (committedDb = db) => {
    if (
      needsPermissionDirectoryOutbox &&
      multiRegionRuntime &&
      !permissionDirectoryTaskId
    ) {
      try {
        // Unshare invalidates before the database settles. Queue repair after
        // settlement so a rollback restoration is durable if re-indexing is
        // temporarily unavailable.
        permissionDirectoryTaskId = await enqueuePermissionDirectorySync(
          committedDb,
          mutation,
          namespace,
          multiRegionRuntime.regionId,
        );
      } catch (error) {
        logger?.error("Permission directory rollback repair could not be queued", {
          error: String(error),
          operation: mutation.operation,
          resource: mutation.resource,
        });
        return;
      }
    }
    if (multiRegionRuntime && permissionDirectoryTaskId) {
      try {
        await drainPermissionDirectorySync(
          committedDb,
          permissionDirectoryTaskId,
          multiRegionRuntime,
          logger,
        );
      } catch (error) {
        // The grant and outbox task have already committed. Preserve the
        // successful mutation result; startup/interval draining owns retry.
        logger?.error("Permission directory reconciliation failed after commit", {
          error: String(error),
          operation: mutation.operation,
          resource: mutation.resource,
        });
      }
      return;
    }
    try {
      await syncDatafnPermissionGrantAfterCommit(
        committedDb,
        mutation,
        namespace,
        multiRegionRuntime,
      );
    } catch (error) {
      logger?.error("Permission directory reconciliation failed after commit", {
        error: String(error),
        operation: mutation.operation,
        resource: mutation.resource,
      });
    }
  };
  const reconcilePermissionDirectoryAfterCommit = async () => {
    if (insideTransaction) {
      // External directory state must never observe the transaction adapter.
      // The enclosing transaction owner is the only layer that knows whether
      // the database committed or rolled back, so it must run reconciliation
      // against the settled outer adapter.
      if (deferPermissionDirectorySync) {
        deferPermissionDirectorySync(syncPermissionDirectoryAfterCommit);
      } else {
        logger?.error("Permission directory reconciliation requires settlement deferral", {
          operation: mutation.operation,
          resource: mutation.resource,
        });
      }
      return;
    }
    await syncPermissionDirectoryAfterCommit();
  };
  // clientId and mutationId are optional. When absent, skip idempotency tracking.
  // EXE-009: Use crypto.randomUUID() for unpredictable anonymous mutation IDs
  const effectiveMutationId = mutation.mutationId || randomUUID();
  const eraseFenceFailure = (error: NamespaceEraseFenceError): MutationResult => ({
    ok: false,
    mutationId: effectiveMutationId,
    affectedIds: [],
    errors: [{ code: error.code, message: error.message, path: "$", retryable: error.retryable }],
    deduped: false,
  });
  let eraseFence: NamespaceWriteFence | undefined;
  if (!insideTransaction) {
    try {
      eraseFence = await prepareNamespaceWriteFence(db, namespace);
    } catch (error) {
      if (error instanceof NamespaceEraseFenceError) return eraseFenceFailure(error);
      throw error;
    }
  }
  // DATA-41: a stored revision is issued only while the current server and
  // resource issue revisions, and only to a retry of the record the stored
  // revision belongs to.
  const dedupedReplay = (cached: MutationResult): MutationResult => {
    if (deferSearchUpdate && cached.ok && receiptMatchesTarget(cached, mutation) &&
        tracksRevisions(mutation.resource, schema)) {
      deferSearchUpdate({ resource: mutation.resource, id: mutation.id, raised: true });
    }
    const { rev: _stored, revTarget: _target, ...replayed } = cached;
    const rev = replayedRevision(cached, mutation);
    return {
      ...replayed,
      // A refusal stored by an earlier release may name a private row.
      errors: publicReplayErrors(schema, cached.errors),
      ...(rev !== undefined && issuesRevisions(schema, mutation.resource) ? { rev } : {}),
      deduped: !isLegacyRefusal(cached),
    };
  };
  // Recheck the receipt under the fence and store success before commit, so
  // a retry cannot delete a new row that reused the same id.
  const txIdempotencyStore =
    (useCommitEventFence || eraseFence) && mutation.clientId && mutation.mutationId && idempotencyStore.withDb
      ? idempotencyStore
      : null;
  let txReplay: MutationResult | null = null;
  let txReceiptConflict = false;
  let txIdempotencyStored = false;
  /** Returns true when a stored result settles this write inside the transaction. */
  const replayInsideTransaction = async (txStore: IdempotencyStore | undefined): Promise<boolean> => {
    if (!txStore) return false;
    if (eraseFence) await txStore.verifyWriteTransaction?.();
    let stored: MutationResult | null;
    try {
      stored = await txStore.get(mutation.clientId!, mutation.mutationId!, mutation);
    } catch (error) {
      throw commitEventsUnavailable(error, useCommitEventFence);
    }
    if (!stored) return false;
    // A concurrent request may have recorded the same receipt key for another record.
    txReceiptConflict = scopedKv && !receiptMatchesTarget(stored, mutation);
    if (!txReceiptConflict && isRetryableMutationResult(stored)) return false;
    txReplay = stored;
    return true;
  };
  /** Stores a successful result through the transaction, and reads it back. */
  const storeInsideTransaction = async (txStore: IdempotencyStore | undefined, result: MutationResult): Promise<void> => {
    if (!txStore || !result.ok) return;
    // A store may log and swallow a failed write; the write must not commit
    // without its result, so read it back and roll back when it is missing.
    // Either failure (a deadlock or lost connection, say) leaves nothing
    // written: retryable, and not stored.
    try {
      await txStore.set(mutation.clientId!, mutation.mutationId!, withRevisionTarget(result, mutation));
      const stored = await txStore.get(mutation.clientId!, mutation.mutationId!);
      if (!stored?.ok) throw new Error("The mutation result could not be stored with the write");
    } catch (error) {
      throw commitEventsUnavailable(error, useCommitEventFence);
    }
    txIdempotencyStored = true;
  };
  /** The reply to a replay found inside the transaction, after it committed nothing. */
  const settleTxReplay = async (): Promise<MutationResult> => {
    await releasePermissionDirectoryTask();
    if (permissionDirectoryTaskId) await reconcilePermissionDirectoryAfterCommit();
    if (txReceiptConflict) {
      return {
        ok: false,
        mutationId: effectiveMutationId,
        affectedIds: [],
        errors: [{ code: "CONFLICT", message: "Mutation receipt does not match the requested record", path: "mutationId", retryable: false }],
        deduped: false,
      };
    }
    return dedupedReplay(txReplay!);
  };

  // Check idempotency only when both IDs are provided
  if (mutation.clientId && mutation.mutationId) {
    const cached = await idempotencyStore.get(
      mutation.clientId,
      mutation.mutationId,
      mutation,
    );
    if (cached && scopedKv && !receiptMatchesTarget(cached, mutation)) {
      return {
        ok: false,
        mutationId: effectiveMutationId,
        affectedIds: [],
        errors: [{ code: "CONFLICT", message: "Mutation receipt does not match the requested record", path: "mutationId", retryable: false }],
        deduped: false,
      };
    }
    if (cached && !isRetryableMutationResult(cached)) {
      return dedupedReplay(cached);
    }
  }

  // Validate operation
  const validOps = [
    "insert",
    "merge",
    "replace",
    "delete",
    "trash",
    "restore",
    "archive",
    "unarchive",
    "share",
    "unshare",
    "relate",
    "modifyRelation",
    "unrelate",
  ];
  if (!validOps.includes(mutation.operation)) {
    const result: MutationResult = {
      ok: false,
      mutationId: effectiveMutationId,
      affectedIds: [],
      errors: [
        {
          code: "DFQL_UNSUPPORTED",
          message: `Unsupported DFQL feature: mutation.operation.${mutation.operation}`,
          path: "operation",
          retryable: false,
        },
      ],
      deduped: false,
    };
    if (mutation.clientId && mutation.mutationId) {
      await idempotencyStore.set(mutation.clientId, mutation.mutationId, withRevisionTarget(result, mutation));
    }
    return result;
  }

  // Refuse before a nontransactional write can remove a watched row.
  if (
    captureDeletes &&
    !insideTransaction &&
    !supportsCommitEventTransactions(db)
  ) {
    return {
      ok: false,
      mutationId: effectiveMutationId,
      affectedIds: [],
      errors: [{
        code: "DFQL_UNSUPPORTED",
        message: COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
        path: "operation",
        retryable: false,
      }],
      deduped: false,
    };
  }

  // PHASE_11: Shareable mutation authorization by access level.
  const resolvedCapabilities = resolveCapabilitiesForResource(schema, mutation.resource);
  if (hasShareableCapability(resolvedCapabilities)) {
    const authzResult = await validateShareableOperationAccess({
      db,
      schema,
      resource: mutation.resource,
      operation: mutation.operation,
      id: mutation.id,
      actorId,
      namespace,
      requireActorForPrivate: false,
    });
    if (!authzResult.ok) {
      const result: MutationResult = {
        ok: false,
        mutationId: effectiveMutationId,
        affectedIds: [],
        errors: [
          {
            code: authzResult.code,
            message: authzResult.message,
            path: authzResult.path,
            retryable: authzResult.code === "FORBIDDEN",
          },
        ],
        deduped: false,
      };
      if (mutation.clientId && mutation.mutationId) {
        await idempotencyStore.set(mutation.clientId, mutation.mutationId, withRevisionTarget(result, mutation));
      }
      return result;
    }
  }

  if (needsPermissionDirectoryOutbox && !insideTransaction) {
    // DDL must happen before any enclosing transaction; the task itself is
    // inserted with the grant so a committed share always has a durable retry.
    await ensurePermissionDirectoryOutbox(db);
  }
  if (
    multiRegionRuntime &&
    mutation.operation === "unshare" &&
    !insideTransaction
  ) {
    // Unshare invalidates the external directory before the database write.
    // Persist repair work on the outer adapter first so a later rollback can
    // never restore the grant without leaving durable re-index work.
    await queuePermissionDirectorySync(db, true);
  }

  // DI-002: Guard evaluation + operation MUST run in same transaction to prevent TOCTOU.
  // When db.transaction is available and a guard is present, wrap the guard check +
  // the entire operation + change tracking in a single transaction.
  // When called from transact.ts (db is already a tx adapter), `db.transaction` on the
  // proxy still exists, but the proxy is the same instance — nested calls are safe because
  // each call to the test mock just creates a new scope; real adapters use savepoints.
  //
  // REL-011: changeTracking.withDb(db) ensures change recording uses the same db
  // that performed the operation (tx db from transact.ts, outer db from push.ts).
  const hasGuard = !!mutation.if;
  // DI-002: Use adapter capabilities to determine transaction support.
  // capabilities.transactions.supported === false means explicitly no support (e.g. memoryAdapter).
  // A rolled-back capture must be able to run again after recovery or a configuration fix.
  let commitEventsUncached = false;
  const transactionFailure = (err: unknown): MutationResult => {
    const unavailable = isCommitEventsUnavailable(err);
    const invalid = isCommitEventsInvalid(err);
    commitEventsUncached = unavailable || invalid;
    return {
      ok: false,
      mutationId: effectiveMutationId,
      affectedIds: [],
      errors: [unavailable
        ? { code: "INTERNAL", message: (err as Error).message, path: "$", retryable: true }
        : invalid
          ? { code: "INTERNAL", message: err.message, path: "$", retryable: false }
          : { code: "INTERNAL", message: "Transaction failed", path: "$", retryable: false }],
      deduped: false,
    };
  };

  // If capabilities are absent/incomplete (e.g. test mocks), fall back to duck-typing.
  const hasTransaction =
    !insideTransaction &&
    (db.capabilities?.transactions?.supported !== false) &&
    typeof db.transaction === "function";

  if (hasTransaction) {
    // Keep guards, relation effects, revisions and change tracking with the write.
    let txMutationResult: MutationResult | null = null;
    let guardFailed = false;

    try {
      await changeTracking.ensureReady();
      await changeTracking.ensureRevisionsReady();
      if (useCommitEventFence) await ensureCommitEventTables(db, namespace);
      // No DDL inside the transaction (MySQL commits it implicitly).
      if (txIdempotencyStore) await txIdempotencyStore.ensureReady?.();
      const fenceNamespace = useCommitEventFence ? namespace : undefined;
      await runCommitEventTransaction(db, { captureDeletes, fenceNamespace, eraseFence }, async (txAdapter) => {
        const txStore = txIdempotencyStore?.withDb!(txAdapter);
        if (await replayInsideTransaction(txStore)) return;
        // DATA-41: the write's own statements decide which revisions it raises.
        const { writeDb: txDb, captureSearchWrites } = trackWrite(
          withCommitEvents(txAdapter, commitEvents, namespace, true), true,
        );
        if (mutation.if) {
          // DI-002: Evaluate the guard under the transaction that applies it.
          const guard = await evaluateGuard(txDb, mutation.resource, mutation.id, mutation.if, schema, namespace);
          if (!guard.match) {
            guardFailed = true;
            throw { __datafnGuardFailed: true };
          }
        }

        // Execute the operation within the transaction
        txMutationResult = await executeMutationCore(
          mutation,
          txDb,
          schema,
          namespace,
          effectiveMutationId,
          changeTracking.withDb(txDb, true, true),
          actorId,
          logger,
          multiRegionRuntime,
          true,
          captureSearchWrites,
        );
        if (txMutationResult.ok && shouldQueuePermissionDirectorySync) {
          await queuePermissionDirectorySync(txDb);
        }
        if (!txMutationResult.ok) {
          // A returned mutation failure is still an aborted transaction. Throw
          // after retaining the public result so adapters roll back relation
          // effects and change tracking together.
          throw { __datafnMutationFailed: true };
        }
        await storeInsideTransaction(txStore, txMutationResult);
      });
    } catch (err: any) {
      if (err instanceof NamespaceEraseFenceError) {
        await releasePermissionDirectoryTask();
        return eraseFenceFailure(err);
      }
      if (hasGuard && err?.__datafnGuardFailed) {
        guardFailed = true;
      } else if (!err?.__datafnMutationFailed) {
        logger?.error("Mutation transaction failed", {
          error: String(err),
          operation: mutation.operation,
          resource: mutation.resource,
          ...commitEventsLogDiagnostics(err),
        });
        txMutationResult = transactionFailure(err);
      }
    }

    if (txReplay) return await settleTxReplay();
    if (guardFailed) {
      await releasePermissionDirectoryTask();
      if (permissionDirectoryTaskId) {
        await syncPermissionDirectoryAfterCommit(db);
      }
      const result: MutationResult = {
        ok: false,
        mutationId: effectiveMutationId,
        affectedIds: [],
        errors: [{ code: "CONFLICT", message: "Guard condition not met", path: "if", retryable: false }],
        deduped: false,
      };
      if (mutation.clientId && mutation.mutationId) {
        await idempotencyStore.set(mutation.clientId, mutation.mutationId, withRevisionTarget(result, mutation));
      }
      return result;
    }

    if (txMutationResult) {
      await releasePermissionDirectoryTask();
      if ((txMutationResult as MutationResult).ok) {
        deferSearchUpdates();
        await reconcilePermissionDirectoryAfterCommit();
      } else if (mutation.operation === "unshare") {
        // Fail-closed unshare invalidates the directory before the database
        // delete. A rolled-back transaction restores the grant, so restore its
        // directory entry from settled outer-adapter state as compensation.
        await syncPermissionDirectoryAfterCommit(db);
      }
      if ((txMutationResult as MutationResult).ok) {
        await updateSearchAfterCommit();
      }
      if (mutation.clientId && mutation.mutationId && !commitEventsUncached && !txIdempotencyStored) {
        await idempotencyStore.set(mutation.clientId, mutation.mutationId, withRevisionTarget(txMutationResult as MutationResult, mutation));
      }
      return txMutationResult as MutationResult;
    }
  } else if (hasGuard) {
    // No transaction available: evaluate guard outside transaction (TOCTOU possible but rare)
    const guardResult = await evaluateGuard(
      db,
      mutation.resource,
      mutation.id,
      mutation.if!,
      schema,
      namespace,
    );

    if (!guardResult.match) {
      await releasePermissionDirectoryTask();
      if (permissionDirectoryTaskId) {
        await reconcilePermissionDirectoryAfterCommit();
      }
      const result: MutationResult = {
        ok: false,
        mutationId: effectiveMutationId,
        affectedIds: [],
        errors: [
          {
            code: "CONFLICT",
            message: "Guard condition not met",
            path: "if",
            retryable: false,
          },
        ],
        deduped: false,
      };
      if (mutation.clientId && mutation.mutationId) {
        await idempotencyStore.set(
          mutation.clientId,
          mutation.mutationId,
          withRevisionTarget(result, mutation),
        );
      }
      return result;
    }
  }

  // REL-011: Execute operation + change tracking using executeMutationCore.
  // changeTracking.withDb(db) ensures the change tracking uses the same db as the
  // operation — when db is a tx adapter (from transact.ts), both are in the transaction.
  if (shouldQueuePermissionDirectorySync && !insideTransaction) {
    // Non-transactional adapters cannot atomically insert the grant and its
    // retry task. Persist the retry first so a committed grant is never left
    // without durable reconciliation if the next write fails.
    await queuePermissionDirectorySync(db, true);
  }

  let result: MutationResult;
  try {
    // DATA-41: outside a caller's transaction, create the revisions table
    // before the write (inside /transact the route creates it beforehand).
    // A failure here releases a permission-directory task leased above.
    if (!insideTransaction) {
      await changeTracking.ensureRevisionsReady();
    }
    // DATA-54: inside /transact the route took the commit-event fence.
    const { writeDb, captureSearchWrites } = trackWrite(
      withCommitEvents(db, commitEvents, namespace, insideTransaction), insideTransaction,
    );
    result = await executeMutationCore(
      mutation,
      writeDb,
      schema,
      namespace,
      effectiveMutationId,
      changeTracking.withDb(writeDb, true, insideTransaction),
      actorId,
      logger,
      multiRegionRuntime,
      insideTransaction,
      captureSearchWrites,
    );
  } catch (error) {
    await releasePermissionDirectoryTask();
    throw error;
  } finally {
    deferSearchUpdates();
  }

  const failedShareCompensation = (result as InternalMutationResult)[
    FAILED_SHARE_COMPENSATION_RESULT
  ];
  if (!result.ok && mutation.operation === "share") {
    if (
      failedShareCompensation &&
      permissionDirectoryTaskId &&
      multiRegionRuntime
    ) {
      permissionDirectoryTaskId = await deferFailedShareCompensation(
        db,
        permissionDirectoryTaskId,
        mutation,
        failedShareCompensation.snapshot,
        failedShareCompensation.error,
        namespace,
        multiRegionRuntime.regionId,
      );
      permissionDirectoryTaskPending = false;
    } else if (permissionDirectoryTaskId) {
      const discarded = await discardPermissionDirectorySync(
        db,
        permissionDirectoryTaskId,
      )
        .catch((error) => {
          logger?.error("Failed share directory task could not be discarded", {
            error: String(error),
            operation: mutation.operation,
            resource: mutation.resource,
            taskId: permissionDirectoryTaskId,
          });
          return false;
        });
      permissionDirectoryTaskId = discarded || !multiRegionRuntime
        ? null
        : await enqueuePermissionDirectorySyncDurably(
            db,
            mutation,
            namespace,
            multiRegionRuntime.regionId,
          );
      permissionDirectoryTaskPending = false;
    }
  } else {
    await releasePermissionDirectoryTask();
  }

  if (result.ok) {
    if (insideTransaction && shouldQueuePermissionDirectorySync) {
      await queuePermissionDirectorySync(db);
    }
    await reconcilePermissionDirectoryAfterCommit();
  } else if (
    permissionDirectoryTaskId ||
    (multiRegionRuntime && mutation.operation === "unshare")
  ) {
    // Clear or repair against settled authoritative state. Outer transact
    // calls must defer this work until their enclosing transaction resolves.
    if (insideTransaction && deferPermissionDirectorySync) {
      await reconcilePermissionDirectoryAfterCommit();
    } else {
      await syncPermissionDirectoryAfterCommit();
    }
  }

  if (result.ok) {
    await updateSearchAfterCommit();
  }

  // Store for idempotency only when IDs were provided
  if (mutation.clientId && mutation.mutationId) {
    // DATA-54: inside atomic /transact the store is bound to the transaction.
    // A store may log and swallow a failed write (on MySQL the transaction
    // survives a failed statement), so with commit events installed read a
    // success back and throw when it is missing: the transact rolls back
    // rather than commit a delete without its result, and reports it as
    // retryable (nothing was written), as it does a failed store or read.
    const storedWithWrite = useCommitEventFence && insideTransaction && result.ok;
    try {
      await idempotencyStore.set(mutation.clientId, mutation.mutationId, withRevisionTarget(result, mutation));
      if (storedWithWrite) {
        const stored = await idempotencyStore.get(mutation.clientId, mutation.mutationId);
        if (!stored?.ok) throw new Error("The mutation result could not be stored with the write");
      }
    } catch (error) {
      if (storedWithWrite) throw commitEventsUnavailable(error);
      throw error;
    }
  }

  return result;
}

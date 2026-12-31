/**
 * Push implementation - upload local mutations with change tracking
 */

import { canReadKv } from "../../kv-key-access.js";
import { runBounded } from "../../routes/query/batch-executor.js";
import type { DatafnSchema } from "../../core-types.js";
import {
  coerceDateFieldsToEpoch,
  findSystemFieldWrite,
  normalizeRelationFkRecord,
  resolveCapabilities,
} from "@datafn/core";
import type { Adapter } from "@superfunctions/db";
import {
  isRetryableMutationResult,
  replayedRevision,
  receiptMatchesTarget,
  withRevisionTarget,
  scopeIdempotencyStore,
  type IdempotencyStore,
  type MutationResult,
} from "../idempotency.js";
import type { SequenceStore } from "./sequence-store.js";
import { ChangeTrackingService, recordWriteChangesWithRetry } from "./change-tracking.js";
import { canonicalRow, issuesRevisions, recordedRevision, recordIdMismatch, REVISION_FIELD, withWriteEvidence } from "../revisions.js";
import type { ChangeEntryInput } from "./change-tracking.js";
import { canReadEveryField, isPrivateShareableResource, resolveAccessLevel } from "../../validation/authz.js";
import {
  applyInactivePropagation,
  applyRelationDeletePolicies,
  commitEventsWriteMayDelete,
  publicReplayErrors,
  logRelationRefusal,
  collectDeletePropagationSeeds,
  collectInactivePropagationSeeds,
  executeRelate,
  executeModifyRelation,
  executeUnrelate,
  extractJoinDeltas,
  extractJoinDeltasFromDB,
  extractRelationRecordDeltasFromDB,
} from "../mutation/relations.js";
import { executeSchemaAwareMerge } from "../mutation/merge-decision.js";
import { isConflictError as isDuplicateRecordError } from "../conflict-error.js";
import {
  isKvMergeUnsupportedError,
  isKvResource,
  isKvValueMerge,
  snapshotKvChange,
  updateKvRecordMerging,
} from "../mutation/kv-merge.js";
import { removeDeletedRecordGrants } from "../mutation/deleted-record-grants.js";
import { stripReadonlyCapabilityFields } from "../mutation/execute.js";
import {
  executeShare,
  executeUnshare,
  getFailedShareCompensation,
  getPermissionsTable,
  syncDatafnPermissionGrantAfterCommit,
} from "../mutation/share.js";
import type { DatafnLogger } from "../../logger.js";
import type { DatafnMultiRegionRuntimeConfig } from "../../plugins/multi-region.js";
import {
  COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
  commitEventsUnavailable,
  ensureCommitEventTables,
  commitEventsLogDiagnostics,
  isCommitEventsInvalid,
  isCommitEventsUnavailable,
  canProtectCommitEventDeletes,
  runCommitEventTransaction,
  withCommitEvents,
  type DatafnCommitEventsConfig,
} from "../commit-events.js";
import { NamespaceEraseFenceError, prepareNamespaceWriteFence, probeNamespaceEraseFence, requiresNamespaceEraseFence } from "../../namespace-erase-state.js";
import { validateShareableOperationAccess } from "../../validation/authz.js";
import { applyRelationInheritanceForUnshare } from "../relations/inheritance.js";
import { lookForOlderTable } from "../migration/spv2.js";
import type { DatafnPushRevision } from "@datafn/core";
import {
  deferFailedShareCompensation,
  discardPermissionDirectorySync,
  drainPermissionDirectorySync,
  enqueuePermissionDirectorySync,
  enqueuePermissionDirectorySyncDurably,
  ensurePermissionDirectoryOutbox,
} from "../mutation/permission-directory-outbox.js";

export interface PushRequest {
  clientId: string;
  mutations: Array<Record<string, unknown>>;
}

export interface PushResult {
  ok: boolean;
  applied: string[]; // mutationIds that were applied
  errors: Array<{
    mutationId: string;
    code: string;
    message: string;
    path: string;
    retryable?: boolean;
  }>;
  cursor: string;
  cursorBefore?: string; // global seq before this push started; absent on early-exit error paths
  cursors?: Record<string, string>; // per-resource max serverSeq after this push
  /**
   * DATA-41: per applied mutation id, the mutated record's revision after the
   * write, with its complete post-write row when the caller may read every
   * field (or `deleted` for a delete). Present only when revisions are on.
   */
  revisions?: Record<string, DatafnPushRevision>;
}

function formatUnknownError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = "cause" in error && error.cause ? `\ncause: ${formatUnknownError(error.cause)}` : "";
  return `${error.stack || error.message}${cause}`;
}

function applyDateCoercion(
  schema: DatafnSchema,
  resource: string,
  data: Record<string, unknown>,
  logger?: DatafnLogger,
): Record<string, unknown> {
  const resourceDef = schema.resources.find((r) => r.name === resource);
  if (!resourceDef || !resourceDef.fields) {
    logger?.warn("Resource not found in schema — skipping date coercion", {
      operation: "applyDateCoercion",
      resource,
    });
    return data;
  }
  return coerceDateFieldsToEpoch({ ...data }, resourceDef.fields);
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
  return resolveCapabilities(schema.capabilities as any, resource.capabilities as any);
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

function isConflictError(error: unknown): boolean {
  return isDuplicateRecordError(error);
}

function isNumberLikeString(value: string): boolean {
  return value.trim() !== "" && Number.isFinite(Number(value));
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left instanceof Date) return valuesEqual(left.getTime(), right);
  if (right instanceof Date) return valuesEqual(left, right.getTime());
  if (Object.is(left, right)) return true;
  if (typeof left === "number" && typeof right === "string" && isNumberLikeString(right)) {
    return left === Number(right);
  }
  if (typeof left === "string" && typeof right === "number" && isNumberLikeString(left)) {
    return Number(left) === right;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => valuesEqual(item, right[index]));
  }
  if (left && right && typeof left === "object" && typeof right === "object") {
    const leftEntries = Object.entries(left as Record<string, unknown>);
    const rightRecord = right as Record<string, unknown>;
    const rightKeys = new Set(Object.keys(rightRecord));
    if (leftEntries.length !== rightKeys.size) return false;
    return leftEntries.every(([key, value]) => rightKeys.has(key) && valuesEqual(value, rightRecord[key]));
  }
  return false;
}

function providedFieldsMatchExisting(
  existing: Record<string, unknown>,
  provided: Record<string, unknown>,
): boolean {
  for (const [key, value] of Object.entries(provided)) {
    if (value === undefined) continue;
    if (!providedValueMatchesExisting(existing[key], value)) return false;
  }
  return true;
}

function providedValueMatchesExisting(existingValue: unknown, providedValue: unknown): boolean {
  if (Array.isArray(existingValue) && Array.isArray(providedValue)) {
    if (providedValue.length <= existingValue.length) {
      return providedValue.every((item, index) => valuesEqual(existingValue[index], item));
    }
  }
  return valuesEqual(existingValue, providedValue);
}

function hasTrashCapability(resolvedCapabilities: unknown[]): boolean {
  return resolvedCapabilities.some((entry) => entry === "trash");
}

function hasArchivableCapability(resolvedCapabilities: unknown[]): boolean {
  return resolvedCapabilities.some((entry) => entry === "archivable");
}

/**
 * DATA-41: reads records back through the caller's own `/query` route, with
 * all of its admission (route tickets, plugin and host authorization, query
 * hooks), and returns the rows that query returned by id. Rows it withholds
 * or returns without `$rev` are absent or unrevisioned in the result.
 */
export type PostWriteRowReader = (
  resource: string,
  ids: readonly string[],
  /** The namespace the push wrote in, as already resolved for the write. */
  namespace: string,
) => Promise<ReadonlyMap<string, Record<string, unknown>>>;

/**
 * Execute push operation - apply mutations with change tracking
 */
export async function executePush(
  request: PushRequest,
  schema: DatafnSchema,
  db: Adapter,
  idempotencyStore: IdempotencyStore,
  namespace: string,
  sequenceStore?: SequenceStore,
  onChange?: import("./change-tracking.js").ChangeNotification,
  actorId?: string,
  logger?: DatafnLogger,
  multiRegionRuntime?: DatafnMultiRegionRuntimeConfig | null,
  postWriteRead?: { read: PostWriteRowReader; concurrency: number },
  /** DATA-54: commit events installed by the host, if any. */
  commitEvents: DatafnCommitEventsConfig | null = null,
  kvReadIds?: ReadonlySet<string>,
): Promise<PushResult> {
  const readPostWriteRows = postWriteRead?.read;
  // DFN-01: idempotency records belong to the request's namespace and actor.
  idempotencyStore = scopeIdempotencyStore(idempotencyStore, { namespace, actorId });
  // Validate clientId at request level - this is a critical error
  if (!request.clientId || typeof request.clientId !== "string") {
    // Return error structure that handler will convert to error response
    return {
      ok: false,
      applied: [],
      errors: [
        {
          mutationId: "",
          code: "DFQL_INVALID",
          message: "Invalid DFQL: clientId must be string",
          path: "clientId",
          retryable: false,
        },
      ],
      cursor: "0",
    };
  }

  // Validate all mutations have matching clientId (SERVER-SYNC-CLIENTID-001)
  for (let i = 0; i < request.mutations.length; i++) {
    const mutation = request.mutations[i] as any;
    if (mutation.clientId && mutation.clientId !== request.clientId) {
      return {
        ok: false,
        applied: [],
        errors: [
          {
            mutationId: mutation.mutationId || "",
            code: "DFQL_INVALID",
            message: `Invalid DFQL: push.mutations[${i}].clientId must equal request.clientId`,
            path: `mutations[${i}].clientId`,
            retryable: false,
          },
        ],
        cursor: "0",
      };
    }
  }

  const applied: string[] = [];
  const errors: Array<{
    mutationId: string;
    code: string;
    message: string;
    path: string;
    retryable?: boolean;
  }> = [];

  // Create change tracking service with user/tenant namespace and optional sequence store
  const changeTracking = new ChangeTrackingService(db, namespace, sequenceStore, onChange);
  changeTracking.useRevisionsOf(schema);
  // Capture the global sequence counter BEFORE any mutations are processed so the client
  // can determine whether foreign changes exist (cursorBefore == localCursor → no foreign changes)
  const cursorBeforeSeq = await changeTracking.getCurrentServerSeq();
  let latestSeq = 0;
  // Track per-resource max serverSeq so the client can advance per-table cursors (FIX-B)
  const resourceSeqs: Record<string, number> = {};
  // DATA-41: set once a write outside a transaction sends its change rows.
  let recordingAttempted = false;

  if (
    multiRegionRuntime &&
    request.mutations.some((mutation) =>
      mutation.operation === "share" || mutation.operation === "unshare"
    )
  ) {
    await ensurePermissionDirectoryOutbox(db);
  }

  // FIX-REL-011: Detect transaction support for atomic mutation units
  let hasTransaction =
    (db.capabilities?.transactions?.supported !== false) &&
    typeof db.transaction === "function";
  if (hasTransaction) {
    // Some adapters (notably drizzle+better-sqlite3) expose transaction support but
    // reject async callbacks. Probe once and downgrade to non-atomic mode when needed.
    // A write outside a transaction would skip the namespace erase fence, so an
    // adapter that has one fails the push here, before any write or receipt.
    await probeNamespaceEraseFence(db);
    try {
      await (db as any).transaction(() => Promise.resolve(undefined));
    } catch (error) {
      const txMsg = String((error as any)?.message || error).toLowerCase();
      if (
        !requiresNamespaceEraseFence(db) && (
          txMsg.includes("cannot return a promise") ||
          txMsg.includes("not supported") ||
          txMsg.includes("not implemented") ||
          txMsg.startsWith("no transactions support in ")
        )
      ) {
        hasTransaction = false;
      } else {
        throw error;
      }
    }
  }
  const canTakeCommitEventFence = !!commitEvents && hasTransaction && canProtectCommitEventDeletes(db);
  if (!hasTransaction) {
    logger?.warn("Push operating in non-atomic mode (adapter does not support transactions)", {
      operation: "push",
      namespace,
    });
  } else {
    await changeTracking.ensureReady();
  }
  await changeTracking.ensureRevisionsReady();

  type SequenceAllocationState = {
    initialBatchAllocated: boolean;
    pool: number[];
  };
  const sequenceAllocation: SequenceAllocationState = {
    initialBatchAllocated: false,
    pool: [],
  };
  /** The erase generation the reserved pool belongs to (see the drop below). */
  let sequencePoolGeneration: number | undefined;
  async function takeNextServerSeq(
    allocation: SequenceAllocationState,
    targetChangeTracking = changeTracking,
  ): Promise<number> {
    if (allocation.pool.length === 0) {
      if (!allocation.initialBatchAllocated) {
        allocation.initialBatchAllocated = true;
        allocation.pool = await targetChangeTracking.getNextServerSeqBatch(
          Math.max(1, request.mutations.length),
        );
      } else {
        allocation.pool = await targetChangeTracking.getNextServerSeqBatch(1);
      }
    }
    return allocation.pool.shift()!;
  }

  /**
   * The serverSeq, op and record to store for a pending change.
   *
   * Clients apply a record's highest-serverSeq change as its state, but seqs
   * in the reserved pool were allocated before the writes that use them, so:
   * - A change on a KV record takes a fresh serverSeq after its write and then
   *   records the stored state (snapshotKvChange), so the record's latest
   *   change reflects its stored state across concurrent requests too.
   * - Taking a fresh serverSeq drops the rest of the reserved pool: no later
   *   change in this request may take a reserved seq below it, so serverSeqs
   *   stay increasing in write order within the request.
   * Changes on other resources keep using the reserved pool, as before.
   */
  async function sequenceChange(
    change: PendingChange,
    allocation: SequenceAllocationState,
    targetDb: Adapter,
    targetChangeTracking = changeTracking,
  ): Promise<{ seq: number; op: PendingChange["op"]; record: Record<string, unknown> | null }> {
    if (!isKvResource(change.resource)) {
      return {
        seq: await takeNextServerSeq(allocation, targetChangeTracking),
        op: change.op,
        record: change.record,
      };
    }
    allocation.initialBatchAllocated = true;
    allocation.pool = [];
    const seq = await targetChangeTracking.getNextServerSeq();
    const snapshot = await snapshotKvChange({
      db: targetDb,
      id: change.id,
      namespace,
      op: change.op,
      record: change.record,
    });
    return { seq, ...snapshot };
  }

  // Pending change entries for a mutation that executed successfully
  type PendingChange = {
    resource: string;
    id: string;
    op: "insert" | "merge" | "replace" | "upsert" | "delete";
    record: Record<string, unknown> | null;
  };

  type ExecuteMutationResult =
    | { ok: true; changes: PendingChange[] }
    | { ok: false; code: string; message: string; path: string };

  async function collectPropagationChanges(
    targetDb: Adapter,
    seeds: Array<{ resource: string; id: string }>,
  ): Promise<PendingChange[]> {
    return (await applyInactivePropagation(targetDb, schema, seeds, namespace)).map((change) => ({
      resource: change.resource,
      id: change.id,
      op: change.op,
      record: change.record,
    }));
  }

  // Keyed by client mutation ids, so no inherited keys (`__proto__`).
  const revisions: Record<string, DatafnPushRevision> = Object.create(null);
  /**
   * DATA-41: the highest revision each record reached in this push, across
   * every committed mutation's changes, its side effects (cascades, setNull,
   * inherited-inactive updates) included.
   */
  const batchRevisions = new Map<string, number>();
  const revisionKey = (resource: string, id: string) => JSON.stringify([resource, id]);
  const noteBatchRevisions = (recorded: ChangeEntryInput[]) => {
    for (const entry of recorded) {
      if (entry.rev === undefined) continue;
      const key = revisionKey(entry.resource, entry.id);
      batchRevisions.set(key, Math.max(batchRevisions.get(key) ?? 0, entry.rev));
    }
  };
  /**
   * DATA-41: a mutation's post-write row (or tombstone) is returned only when
   * no later mutation of this push changed the record again, so the client
   * never installs a state a later write of its own batch replaced; a
   * superseded entry keeps only its revision.
   */
  /**
   * DATA-41: a mutation id the batch used for more than one record; its
   * single response slot cannot say which record a revision belongs to,
   * so it carries none.
   */
  const revisionTargets = new Map<string, string>();
  const ambiguousRevisionIds = new Set<string>();
  /**
   * DATA-41: a post-write row is disclosed only when the caller's own query
   * of that record, run after every write of the push (so no write of the
   * batch can make the decision stale) and outside any write transaction,
   * returns exactly that row at the same revision.
   * Without a reader (direct handler use, where no host read policy applies)
   * the row read in the write's transaction is returned.
   */
  const settledRevisions = async (): Promise<Record<string, DatafnPushRevision>> => {
    const settled: Record<string, DatafnPushRevision> = Object.create(null);
    const readBackIds = new Map<string, Set<string>>();
    for (const [mutationId, revision] of Object.entries(revisions)) {
      if (ambiguousRevisionIds.has(mutationId)) continue;
      const latest = batchRevisions.get(revisionKey(revision.resource, revision.id)) ?? revision.rev;
      settled[mutationId] = latest > revision.rev
        ? { resource: revision.resource, id: revision.id, rev: revision.rev }
        : revision;
      if (latest <= revision.rev && revision.record && readPostWriteRows) {
        const ids = readBackIds.get(revision.resource) ?? new Set<string>();
        readBackIds.set(revision.resource, ids.add(revision.id));
      }
    }
    if (!readPostWriteRows || readBackIds.size === 0) return settled;
    const readBack = new Map<string, ReadonlyMap<string, Record<string, unknown>>>();
    // Bounded like a batch query (limits.maxBatchQueryConcurrency).
    await runBounded([...readBackIds].map(([resource, ids]) => async () => {
      try {
        readBack.set(resource, await readPostWriteRows(resource, [...ids], namespace));
      } catch {
        // Fail closed: the revision is returned without a row.
      }
    }), postWriteRead?.concurrency ?? 20);
    // The query proves only that the caller may read the row: the row
    // returned is the one read in the write's transaction, and only when the
    // query returned exactly that row (a hook that redirects, rewrites or
    // trims it leaves the revision alone).
    for (const [mutationId, revision] of Object.entries(settled)) {
      if (!revision.record) continue;
      const row = readBack.get(revision.resource)?.get(revision.id);
      if (!row || canonicalRow(row) !== canonicalRow(revision.record)) {
        settled[mutationId] = { resource: revision.resource, id: revision.id, rev: revision.rev };
      }
    }
    return settled;
  };

  /**
   * DATA-41: the mutated record's revision and complete row after the write,
   * read on `targetDb` (the write's transaction when there is one). Without
   * a transaction (`inTransaction` false) the write and its revision commit
   * separately, so another write may land between them and the row read
   * here: the result carries the revision alone, with no row or tombstone.
   */
  async function postWriteRevision(
    mut: any,
    targetDb: Adapter,
    recorded: ChangeEntryInput[],
    inTransaction: boolean,
  ): Promise<DatafnPushRevision | undefined> {
    if (typeof mut.id !== "string" || !issuesRevisions(schema, mut.resource)) return undefined;
    const rev = recordedRevision(recorded, mut.resource, mut.id);
    if (rev === undefined) return undefined;
    const base = { resource: mut.resource as string, id: mut.id as string, rev };
    if (!inTransaction) return base;
    const last = [...recorded].reverse().find((entry) => entry.resource === mut.resource && entry.id === mut.id);
    if (last?.op === "delete") return { ...base, deleted: true };
    const row = (await targetDb.findOne({
      model: mut.resource,
      where: [{ field: "id", operator: "eq", value: mut.id }],
      namespace,
    })) as Record<string, unknown> | null;
    if (!row || !canReadEveryField(schema, mut.resource, row)) return base;
    // Record-level access was checked before the write; a grant revoked
    // since then must not let the reply disclose the row, so it is checked
    // again in the write's transaction.
    if (
      isPrivateShareableResource(schema, mut.resource) &&
      !(await resolveAccessLevel(targetDb, schema, mut.resource, mut.id, actorId, namespace))
    ) {
      return base;
    }
    // The row carries its revision as `$rev` metadata, so a host filter that
    // trims the row and drops `$rev` leaves the client without a revision.
    return { ...base, record: { ...row, [REVISION_FIELD]: rev } };
  }

  // Local dedup: track mutations processed in this batch (clientId:mutationId → ok)
  const batchLocalSeen = new Map<string, boolean>();

  /**
   * Execute a single push mutation's DB operation against a given adapter.
   */
  async function executeMutationOp(
    mut: any,
    targetDb: Adapter,
  ): Promise<ExecuteMutationResult> {
    const resolvedCapabilities = resolveCapabilitiesForResource(schema, mut.resource);
    if (
      (mut.operation === "insert" || mut.operation === "merge" || mut.operation === "replace") &&
      typeof mut.record === "object" &&
      mut.record !== null
    ) {
      const systemField = findSystemFieldWrite(schema.relations, mut.resource, mut.record);
      if (systemField) {
        return {
          ok: false,
          code: "DFQL_INVALID",
          message: `Field is read-only: ${systemField} on ${mut.resource}`,
          path: `record.${systemField}`,
        };
      }
      if (recordIdMismatch(schema, mut)) {
        return {
          ok: false,
          code: "DFQL_INVALID",
          message: `Invalid DFQL: record.id must equal the mutation id on ${mut.resource}`,
          path: "record.id",
        };
      }
    }
    switch (mut.operation) {
      case "insert": {
        const coercedData = applyDateCoercion(schema, mut.resource, mut.record || {}, logger);
        const normalizedData = normalizeRelationFkRecord(schema, mut.resource, coercedData);
        const strippedRecord = stripReadonlyCapabilityFields(normalizedData, resolvedCapabilities);
        const insertRecord = injectCapabilityFieldsOnInsert(
          strippedRecord,
          resolvedCapabilities,
          actorId,
        );
        const existing = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        if (
          existing &&
          canReadKv(kvReadIds, mut.resource, mut.id) &&
          providedFieldsMatchExisting(existing as Record<string, unknown>, {
            id: mut.id,
            ...strippedRecord,
          })
        ) {
          return { ok: true, changes: [] };
        }
        if (existing) {
          return {
            ok: false,
            code: "CONFLICT",
            message: "Record already exists",
            path: "id",
          };
        }
        const data = isKvResource(mut.resource) ? { ...insertRecord, id: mut.id } : { id: mut.id, ...insertRecord };
        try {
          await targetDb.create({ model: mut.resource, data, namespace });
        } catch (error) {
          if (!isConflictError(error)) throw error;
          return {
            ok: false,
            code: "CONFLICT",
            message: "Record already exists",
            path: "id",
          };
        }
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          [{ resource: mut.resource, id: mut.id }],
        );
        return {
          ok: true,
          changes: [
            { resource: mut.resource, id: mut.id, op: "insert", record: data },
            ...propagationChanges,
          ],
        };
      }
      case "merge": {
        const coercedData = applyDateCoercion(schema, mut.resource, mut.record || {}, logger);
        const normalizedData = normalizeRelationFkRecord(schema, mut.resource, coercedData);
        const strippedRecord = stripReadonlyCapabilityFields(normalizedData, resolvedCapabilities);
        const updateData = injectCapabilityFieldsOnUpdate(
          strippedRecord,
          resolvedCapabilities,
          actorId,
        );
        const createData = injectCapabilityFieldsOnInsert(
          strippedRecord,
          resolvedCapabilities,
          actorId,
        );
        const strictUpdateNotFound =
          targetDb.capabilities?.operations?.strictUpdateNotFound === true;
        const kvValueMerge = isKvValueMerge(mut);
        // The complete stored KV record written by a KV value merge, which
        // the change record must carry so a pull never applies a bare patch.
        let kvMergedData: Record<string, unknown> | undefined;
        const mergeResult = await executeSchemaAwareMerge({
          schema, resource: mut.resource, id: mut.id, delta: createData,
          update: async () => {
            if (kvValueMerge) {
              kvMergedData = await updateKvRecordMerging({
                db: targetDb,
                resource: mut.resource,
                id: mut.id,
                namespace,
                data: updateData,
                inTransaction: hasTransaction,
              });
              return;
            }
            const updated = await targetDb.update({ model: mut.resource, where: [{ field: "id", operator: "eq", value: mut.id }], data: updateData, namespace });
            if (strictUpdateNotFound && updated === undefined) {
              throw { name: "NotFoundError", message: "Record not found after update" };
            }
          },
          create: async (record) => {
            await targetDb.create({ model: mut.resource, data: record, namespace });
          },
          ...(strictUpdateNotFound
            ? {}
            : {
                findOne: async () => targetDb.findOne({ model: mut.resource, where: [{ field: "id", operator: "eq", value: mut.id }], namespace }),
              }),
        });
        if (mergeResult.ok) {
          const changeRecordData =
            mergeResult.mode === "create" ? createData : kvMergedData ?? updateData;
          const propagationChanges = await collectPropagationChanges(
            targetDb,
            [{ resource: mut.resource, id: mut.id }],
          );
          return {
            ok: true,
            changes: [
              {
                resource: mut.resource,
                id: mut.id,
                op: "merge",
                record: { id: mut.id, ...changeRecordData },
              },
              ...propagationChanges,
            ],
          };
        }
        if (mergeResult.code === "NOT_FOUND") return { ok: false, code: "NOT_FOUND", message: `Record not found: ${mut.id}`, path: "id" };
        if (isKvMergeUnsupportedError(mergeResult.error)) {
          // Retrying cannot help an adapter that cannot run the KV merge.
          return { ok: false, code: "DFQL_UNSUPPORTED", message: (mergeResult.error as Error).message, path: "record.value" };
        }
        logger?.error("Push merge failed", { error: String(mergeResult.error), operation: mut.operation, resource: mut.resource, id: mut.id });
        return { ok: false, code: "INTERNAL", message: "Internal error", path: "$" };
      }
      case "replace": {
        const coercedData = applyDateCoercion(schema, mut.resource, mut.record || {}, logger);
        const normalizedData = normalizeRelationFkRecord(schema, mut.resource, coercedData);
        const strippedRecord = stripReadonlyCapabilityFields(normalizedData, resolvedCapabilities);
        const createData = injectCapabilityFieldsOnInsert(
          strippedRecord,
          resolvedCapabilities,
          actorId,
        );
        const updateData = injectCapabilityFieldsOnUpdate(
          strippedRecord,
          resolvedCapabilities,
          actorId,
        );
        const persistedRecord = await targetDb.upsert({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          create: { id: mut.id, ...createData },
          update: updateData,
          namespace,
          conflictTarget: "id",
        });
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          [{ resource: mut.resource, id: mut.id }],
        );
        return {
          ok: true,
          changes: [
            {
              resource: mut.resource,
              id: mut.id,
              op: "replace",
              record: { id: mut.id, ...(persistedRecord as Record<string, unknown>) },
            },
            ...propagationChanges,
          ],
        };
      }
      case "delete": {
        const existing = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        if (!existing) {
          return { ok: true, changes: [] };
        }
        const relationPolicyResult = await applyRelationDeletePolicies(
          targetDb,
          schema,
          mut.resource,
          mut.id,
          namespace,
        );
        if (!relationPolicyResult.ok) {
          // The restricted row's identity goes to the server's logs only, and a
          // failing logger cannot change the refusal.
          logRelationRefusal(
            logger,
            "Push delete refused by a relation policy",
            { operation: "delete", resource: mut.resource, code: relationPolicyResult.code },
            relationPolicyResult,
          );
          return relationPolicyResult;
        }
        await targetDb.delete({ model: mut.resource, where: [{ field: "id", operator: "eq", value: mut.id }], namespace });
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          await collectDeletePropagationSeeds(targetDb, schema, mut, relationPolicyResult.changes, namespace),
        );
        return {
          ok: true,
          changes: [
            { resource: mut.resource, id: mut.id, op: "delete", record: null },
            ...relationPolicyResult.changes,
            ...propagationChanges,
          ],
        };
      }
      case "trash": {
        if (!hasTrashCapability(resolvedCapabilities)) {
          return {
            ok: false,
            code: "DFQL_UNSUPPORTED",
            message: "Unsupported DFQL feature: mutation.operation.trash",
            path: "operation",
          };
        }

        const existing = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        if (!existing) {
          return { ok: false, code: "NOT_FOUND", message: `Record not found: ${mut.id}`, path: "id" };
        }

        const trashPayload = injectCapabilityFieldsOnUpdate(
          { trashedAt: Date.now(), trashedBy: actorId ?? null },
          resolvedCapabilities,
          actorId,
        );
        await targetDb.update({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          data: trashPayload,
          namespace,
        });
        const updated = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        const changeRecord = (updated as Record<string, unknown> | null) ?? {
          id: mut.id,
          ...(existing as Record<string, unknown>),
          ...trashPayload,
        };
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          [{ resource: mut.resource, id: mut.id }],
        );
        return {
          ok: true,
          changes: [
            { resource: mut.resource, id: mut.id, op: "merge", record: changeRecord },
            ...propagationChanges,
          ],
        };
      }
      case "restore": {
        if (!hasTrashCapability(resolvedCapabilities)) {
          return {
            ok: false,
            code: "DFQL_UNSUPPORTED",
            message: "Unsupported DFQL feature: mutation.operation.restore",
            path: "operation",
          };
        }

        const existing = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        if (!existing) {
          return { ok: false, code: "NOT_FOUND", message: `Record not found: ${mut.id}`, path: "id" };
        }

        const existingRecord = existing as Record<string, unknown>;
        const isCurrentlyTrashed =
          existingRecord.trashedAt !== null && existingRecord.trashedAt !== undefined;
        if (!isCurrentlyTrashed) {
          return { ok: true, changes: [] };
        }

        const restorePayload = injectCapabilityFieldsOnUpdate(
          { trashedAt: null, trashedBy: null },
          resolvedCapabilities,
          actorId,
        );
        await targetDb.update({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          data: restorePayload,
          namespace,
        });
        const updated = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        const changeRecord = (updated as Record<string, unknown> | null) ?? {
          id: mut.id,
          ...existingRecord,
          ...restorePayload,
        };
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          [{ resource: mut.resource, id: mut.id }],
        );
        return {
          ok: true,
          changes: [
            { resource: mut.resource, id: mut.id, op: "merge", record: changeRecord },
            ...propagationChanges,
          ],
        };
      }
      case "archive": {
        if (!hasArchivableCapability(resolvedCapabilities)) {
          return {
            ok: false,
            code: "DFQL_UNSUPPORTED",
            message: "Unsupported DFQL feature: mutation.operation.archive",
            path: "operation",
          };
        }

        const existing = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        if (!existing) {
          return { ok: false, code: "NOT_FOUND", message: `Record not found: ${mut.id}`, path: "id" };
        }

        const archivePayload = injectCapabilityFieldsOnUpdate(
          { isArchived: true },
          resolvedCapabilities,
          actorId,
        );
        await targetDb.update({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          data: archivePayload,
          namespace,
        });
        const updated = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        const changeRecord = (updated as Record<string, unknown> | null) ?? {
          id: mut.id,
          ...(existing as Record<string, unknown>),
          ...archivePayload,
        };
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          [{ resource: mut.resource, id: mut.id }],
        );
        return {
          ok: true,
          changes: [
            { resource: mut.resource, id: mut.id, op: "merge", record: changeRecord },
            ...propagationChanges,
          ],
        };
      }
      case "unarchive": {
        if (!hasArchivableCapability(resolvedCapabilities)) {
          return {
            ok: false,
            code: "DFQL_UNSUPPORTED",
            message: "Unsupported DFQL feature: mutation.operation.unarchive",
            path: "operation",
          };
        }

        const existing = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        if (!existing) {
          return { ok: false, code: "NOT_FOUND", message: `Record not found: ${mut.id}`, path: "id" };
        }

        const unarchivePayload = injectCapabilityFieldsOnUpdate(
          { isArchived: false },
          resolvedCapabilities,
          actorId,
        );
        await targetDb.update({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          data: unarchivePayload,
          namespace,
        });
        const updated = await targetDb.findOne({
          model: mut.resource,
          where: [{ field: "id", operator: "eq", value: mut.id }],
          namespace,
        });
        const changeRecord = (updated as Record<string, unknown> | null) ?? {
          id: mut.id,
          ...(existing as Record<string, unknown>),
          ...unarchivePayload,
        };
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          [{ resource: mut.resource, id: mut.id }],
        );
        return {
          ok: true,
          changes: [
            { resource: mut.resource, id: mut.id, op: "merge", record: changeRecord },
            ...propagationChanges,
          ],
        };
      }
      case "share": {
        const shareResult = await executeShare(
          targetDb,
          mut as any,
          resolvedCapabilities,
          namespace,
          actorId,
          logger,
          multiRegionRuntime,
        );
        if (!shareResult.ok) {
          return {
            ok: false,
            code: shareResult.code,
            message: shareResult.message,
            path: shareResult.path,
          };
        }
        return {
          ok: true,
          changes: [
            {
              resource: getPermissionsTable(mut.resource),
              id: String(shareResult.permissionRecord.id),
              op: "upsert",
              record: shareResult.permissionRecord,
            },
          ],
        };
      }
      case "unshare": {
        const unshareResult = await executeUnshare(
          targetDb,
          mut as any,
          resolvedCapabilities,
          namespace,
          actorId,
          logger,
          multiRegionRuntime,
        );
        if (!unshareResult.ok) {
          return {
            ok: false,
            code: unshareResult.code,
            message: unshareResult.message,
            path: unshareResult.path,
          };
        }
        await applyRelationInheritanceForUnshare({
          db: targetDb, schema, namespace, parentResource: mut.resource, parentId: mut.scope === "resource" ? null : mut.id,
          ...unshareResult, keepShared: true,
        });
        if (!unshareResult.deleted) {
          return { ok: true, changes: [] };
        }
        return {
          ok: true,
          changes: [
            {
              resource: getPermissionsTable(mut.resource),
              id: unshareResult.changeId,
              op: "delete",
              record: null,
            },
          ],
        };
      }
      case "relate": {
        // JSY-001: pass actorId for relation capability field injection parity with direct mutation path
        const result = await executeRelate(targetDb, schema, mut, namespace, actorId);
        if (!result.ok) {
          return { ok: false, code: result.code, message: result.message, path: result.path };
        }
        const changes: PendingChange[] = [];
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          collectInactivePropagationSeeds(mut, schema),
        );
        for (const delta of await extractRelationRecordDeltasFromDB(targetDb, mut, schema, namespace)) {
          changes.push({ resource: delta.resource, id: delta.id, op: delta.op, record: delta.record });
        }
        // JSY-002: read back persisted join rows to include server-injected capability fields
        for (const delta of await extractJoinDeltasFromDB(targetDb, mut, schema, namespace)) {
          changes.push({
            resource: delta.resource,
            id: delta.id,
            op: delta.op as "upsert" | "delete",
            record: delta.record,
          });
        }
        changes.push(...propagationChanges);
        return { ok: true, changes };
      }
      case "modifyRelation": {
        // JSY-001: pass actorId for relation capability field injection parity with direct mutation path
        const result = await executeModifyRelation(targetDb, schema, mut, namespace, actorId);
        if (!result.ok) {
          return { ok: false, code: result.code, message: result.message, path: result.path };
        }
        const changes: PendingChange[] = [];
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          collectInactivePropagationSeeds(mut, schema),
        );
        for (const delta of await extractRelationRecordDeltasFromDB(targetDb, mut, schema, namespace)) {
          changes.push({ resource: delta.resource, id: delta.id, op: delta.op, record: delta.record });
        }
        // JSY-002: read back persisted join rows to include server-injected capability fields
        for (const delta of await extractJoinDeltasFromDB(targetDb, mut, schema, namespace)) {
          changes.push({
            resource: delta.resource,
            id: delta.id,
            op: delta.op as "upsert" | "delete",
            record: delta.record,
          });
        }
        changes.push(...propagationChanges);
        return { ok: true, changes };
      }
      case "unrelate": {
        const result = await executeUnrelate(targetDb, schema, mut, namespace);
        if (!result.ok) {
          return { ok: false, code: result.code, message: result.message, path: result.path };
        }
        const changes: PendingChange[] = [];
        const propagationChanges = await collectPropagationChanges(
          targetDb,
          collectInactivePropagationSeeds(mut, schema),
        );
        for (const delta of await extractRelationRecordDeltasFromDB(targetDb, mut, schema, namespace)) {
          changes.push({ resource: delta.resource, id: delta.id, op: delta.op, record: delta.record });
        }
        for (const delta of extractJoinDeltas(mut, schema)) {
          changes.push({
            resource: delta.resource,
            id: delta.id,
            op: delta.op as "upsert" | "delete",
            record: delta.record,
          });
        }
        changes.push(...propagationChanges);
        return { ok: true, changes };
      }
      default:
        return { ok: false, code: "DFQL_UNSUPPORTED", message: `Unsupported DFQL feature: mutation.operation.${mut.operation}`, path: "operation" };
    }
  }

  /**
   * Record a mutation as failed in errors list and idempotency store.
   */
  async function recordMutationFailure(
    mut: any,
    code: string,
    message: string,
    path: string,
    options: { remember?: boolean; retryable?: boolean } = {},
  ) {
    const retryable = options.retryable ?? (code === "INTERNAL" ||
      code === "MUTATION_FAILED" ||
      code === "NOT_FOUND" ||
      (code === "CONFLICT" && path === "id" && mut.operation === "insert"));
    errors.push({ mutationId: mut.mutationId, code, message, path, retryable });
    const failResult: MutationResult = {
      ok: false, mutationId: mut.mutationId, affectedIds: [],
      errors: [{ code, message, path, retryable }], deduped: false,
    };
    if (options.remember !== false) await idempotencyStore.set(mut.clientId, mut.mutationId, withRevisionTarget(failResult, mut));
    batchLocalSeen.set(`${mut.clientId}:${mut.mutationId}`, false);
  }

  /**
   * Record a mutation as successfully applied.
   */
  async function recordMutationSuccess(mut: any, revision?: DatafnPushRevision, storedWithWrite = false) {
    applied.push(mut.mutationId);
    if (revision) revisions[mut.mutationId] = revision;
    if (!storedWithWrite) await idempotencyStore.set(mut.clientId, mut.mutationId, successResult(mut, revision));
    batchLocalSeen.set(`${mut.clientId}:${mut.mutationId}`, true);
  }

  /** The result stored for a mutation that was applied. */
  function successResult(mut: any, revision?: DatafnPushRevision): MutationResult {
    return withRevisionTarget({
      ok: true, mutationId: mut.mutationId, affectedIds: [mut.id], errors: [], deduped: false,
      ...(revision ? { rev: revision.rev, revTarget: { resource: revision.resource, id: revision.id } } : {}),
    }, mut);
  }

  /** Whether a stored result settles a replayed mutation without running it again. */
  function settlesReplay(stored: MutationResult | null): stored is MutationResult {
    return Boolean(stored && (stored.ok || (stored.errors?.length && !isRetryableMutationResult(stored))));
  }

  /** Reports a replayed mutation from its stored result. */
  function replayStoredResult(mut: any, stored: MutationResult) {
    const batchKey = `${mut.clientId}:${mut.mutationId}`;
    if (stored.ok) {
      applied.push(mut.mutationId);
      // A deduplicated reply carries the stored revision without a row, so
      // it discloses nothing the caller cannot read now, and only to a
      // retry of the record that revision belongs to.
      const replayRev = replayedRevision(stored, mut);
      if (replayRev !== undefined && issuesRevisions(schema, mut.resource)) {
        revisions[mut.mutationId] = { resource: mut.resource, id: mut.id, rev: replayRev };
      }
      batchLocalSeen.set(batchKey, true);
      return;
    }
    // A refusal stored by an earlier release may name a private row.
    const [error] = publicReplayErrors(schema, stored.errors);
    errors.push({ mutationId: mut.mutationId, code: error.code, message: error.message, path: error.path || "$", retryable: false });
    batchLocalSeen.set(batchKey, false);
  }

  // ---- Process each mutation ----
  for (const mutation of request.mutations) {
    const mut = mutation as any;
    let permissionDirectoryTaskId: string | null = null;
    const removeGrantsAfterDelete = async (removed: boolean) => {
      for (const taskId of mut.operation === "delete" ? await removeDeletedRecordGrants({ db, schema, resource: mut.resource, id: mut.id, removed, namespace, regionId: multiRegionRuntime?.regionId, logger }) : []) {
        // The caller settles the last task.
        if (permissionDirectoryTaskId) await reconcilePermissionDirectoryAfterSettlement();
        permissionDirectoryTaskId = taskId;
      }
    };
    const reconcilePermissionDirectoryAfterSettlement = async (
      durableUnshare = false,
    ) => {
      if (!multiRegionRuntime) return;
      if (
        durableUnshare &&
        mut.operation === "unshare" &&
        !permissionDirectoryTaskId
      ) {
        try {
          permissionDirectoryTaskId = await enqueuePermissionDirectorySync(
            db,
            mut,
            namespace,
            multiRegionRuntime.regionId,
          );
        } catch (error) {
          logger?.error("Push permission directory rollback repair could not be queued", {
            error: String(error),
            operation: mut.operation,
            resource: mut.resource,
          });
          return;
        }
      }
      if (permissionDirectoryTaskId) {
        try {
          await drainPermissionDirectorySync(
            db,
            permissionDirectoryTaskId,
            multiRegionRuntime,
            logger,
          );
        } catch (error) {
          // The database mutation and durable task have already committed.
          // Keep the client result stable and let scheduled draining retry.
          logger?.error("Push permission directory reconciliation deferred", {
            error: mut.operation === "delete" ? "not logged, as it can name the record" : String(error),
            operation: mut.operation,
            resource: mut.resource,
            taskId: permissionDirectoryTaskId,
          });
        }
        return;
      }
      await syncDatafnPermissionGrantAfterCommit(
        db,
        mut,
        namespace,
        multiRegionRuntime,
      ).catch((error) => {
        logger?.error("Push permission directory reconciliation failed after commit", {
          error: String(error),
          operation: mut.operation,
          resource: mut.resource,
        });
      });
    };

    // Validate required fields
    if (!mut.clientId || !mut.mutationId) {
      errors.push({ mutationId: mut.mutationId || "", code: "DFQL_INVALID", message: "Invalid DFQL: missing clientId or mutationId", path: "$", retryable: false });
      continue;
    }

    const batchKey = `${mut.clientId}:${mut.mutationId}`;
    // A mutation without a record id (a scope operation) never matches a record's key.
    const target = JSON.stringify([mut.resource ?? null, typeof mut.id === "string" ? mut.id : null]);
    if ((revisionTargets.get(mut.mutationId) ?? target) !== target) {
      if (kvReadIds !== undefined) {
        errors.push({ mutationId: mut.mutationId, code: "CONFLICT", message: "Mutation receipt does not match the requested record", path: "mutationId", retryable: false });
        continue;
      }
      ambiguousRevisionIds.add(mut.mutationId);
    }
    revisionTargets.set(mut.mutationId, target);

    // Intra-batch dedup
    if (batchLocalSeen.has(batchKey)) {
      if (batchLocalSeen.get(batchKey)) applied.push(mut.mutationId);
      continue;
    }

    // Cross-batch dedup
    const cached = await idempotencyStore.get(mut.clientId, mut.mutationId, mut);
    if (cached && kvReadIds !== undefined && !receiptMatchesTarget(cached, mut)) {
      errors.push({ mutationId: mut.mutationId, code: "CONFLICT", message: "Mutation receipt does not match the requested record", path: "mutationId", retryable: false });
      continue;
    }
    if (settlesReplay(cached)) {
      replayStoredResult(mut, cached);
      continue;
    }

    let eraseFence: Awaited<ReturnType<typeof prepareNamespaceWriteFence>>;
    if (hasTransaction) {
      try {
        eraseFence = await prepareNamespaceWriteFence(db, namespace);
      } catch (error) {
        if (!(error instanceof NamespaceEraseFenceError)) throw error;
        await recordMutationFailure(mut, error.code, error.message, "$", { remember: false, retryable: error.retryable });
        continue;
      }
      // An erase that ran since the pool was reserved wrote its tombstones
      // above it: a replica past those would miss a change that took a
      // reserved sequence, so later changes take fresh ones.
      if (eraseFence && eraseFence.generation !== sequencePoolGeneration) {
        sequencePoolGeneration = eraseFence.generation;
        sequenceAllocation.pool = [];
      }
    }

    const shareableAuthz = await validateShareableOperationAccess({
      db,
      schema,
      resource: mut.resource,
      operation: mut.operation,
      id: typeof mut.id === "string" ? mut.id : undefined,
      actorId,
      namespace,
      requireActorForPrivate: true,
    });
    if (!shareableAuthz.ok) {
      await recordMutationFailure(
        mut,
        shareableAuthz.code,
        shareableAuthz.message,
        shareableAuthz.path,
      );
      continue;
    }

    if (multiRegionRuntime && mut.operation === "unshare") {
      try {
        // Directory invalidation happens before the permission-row delete.
        // Persist repair work on the settled outer adapter first so commit or
        // rollback can always converge from authoritative database state.
        permissionDirectoryTaskId = await enqueuePermissionDirectorySync(
          db,
          mut,
          namespace,
          multiRegionRuntime.regionId,
          { pending: true },
        );
      } catch (error) {
        logger?.error("Push unshare durability prerequisite failed", {
          error: String(error),
          operation: mut.operation,
          resource: mut.resource,
        });
        await recordMutationFailure(
          mut,
          "INTERNAL",
          "Permission directory repair could not be persisted",
          "$",
        );
        continue;
      }
    }

    await lookForOlderTable(db, schema, mut, namespace);
    const captureDeletes = !!commitEvents && commitEventsWriteMayDelete(schema, commitEvents, mut);
    const notificationTarget = isKvResource(mut.resource) &&
      (mut.operation === "share" || mut.operation === "unshare")
      ? {
        resource: mut.resource,
        id: mut.scope !== "resource" && typeof mut.id === "string" ? mut.id : null,
        ...(mut.scope === "resource" ? { resourceWide: true as const } : {}),
      }
      : undefined;
    // FIX-REL-011: When transactions are supported, wrap operation + change tracking atomically
    if (hasTransaction) {
      let mutationSucceeded = false;
      // Sequence reservations made through a transaction-bound database store
      // are valid only if that transaction commits. Work on a copy and publish
      // the remaining pool after commit; rollback leaves the shared state
      // untouched. External primary stores may leave harmless gaps, but no
      // rolled-back reservation can leak into a later transaction.
      const txSequenceAllocation: SequenceAllocationState = {
        initialBatchAllocated: sequenceAllocation.initialBatchAllocated,
        pool: [...sequenceAllocation.pool],
      };
      let mutationLatestSeq = 0;
      let mutationRevision: DatafnPushRevision | undefined;
      let mutationRecorded: ChangeEntryInput[] = [];
      const mutationResourceSeqs: Record<string, number> = {};
      const pendingChangeEvents: number[] = [];
      // Settle replays and store their successful results under the same fence as capture.
      const useCommitEventFence = canTakeCommitEventFence && (mut.operation !== "unrelate" || captureDeletes);
      const txIdempotency = (useCommitEventFence || eraseFence) && idempotencyStore.withDb ? idempotencyStore : null;
      let txReplay: MutationResult | null = null;
      let txReceiptConflict = false;
      let storedWithWrite = false;
      try {
        if (useCommitEventFence || eraseFence) {
          // Initialize durable tables before any transaction starts.
          if (useCommitEventFence) await ensureCommitEventTables(db, namespace);
          try {
            await txIdempotency?.ensureReady?.();
          } catch (error) {
            throw commitEventsUnavailable(error, useCommitEventFence);
          }
        }
        const fenceNamespace = useCommitEventFence ? namespace : undefined;
        await runCommitEventTransaction(db, { captureDeletes, fenceNamespace, eraseFence }, async (txAdapter) => {
          const txStore = txIdempotency?.withDb!(txAdapter);
          if (txStore) {
            if (eraseFence) await txStore.verifyWriteTransaction?.();
            let stored: MutationResult | null;
            try {
              stored = await txStore.get(mut.clientId, mut.mutationId, mut);
            } catch (error) {
              throw commitEventsUnavailable(error, useCommitEventFence);
            }
            // A concurrent push may have recorded this receipt key for another record.
            txReceiptConflict = !!stored && kvReadIds !== undefined && !receiptMatchesTarget(stored, mut);
            if (txReceiptConflict || settlesReplay(stored)) {
              txReplay = stored;
              return;
            }
          }
          // DATA-41: the write's own statements decide which revisions it raises.
          const txDb = withWriteEvidence(withCommitEvents(txAdapter, commitEvents, namespace, true), true);
          // Execute operation inside transaction
          const opResult = await executeMutationOp(mut, txDb);
          if (!opResult.ok) {
            // Signal failure without aborting transaction (we handle it below)
            throw { __opFailed: true, ...opResult };
          }
          if (multiRegionRuntime && mut.operation === "share") {
            permissionDirectoryTaskId = await enqueuePermissionDirectorySync(
              txDb,
              mut,
              namespace,
              multiRegionRuntime.regionId,
            );
          }

          // Build and record changes inside the same transaction
          const changes = opResult.changes;
          // Change notifications describe committed state, so suppress the
          // transaction-bound service callback and publish only after commit.
          const txChangeTracking = changeTracking.withDb(txDb, false, true);
          const recorded: ChangeEntryInput[] = [];
          mutationRecorded = recorded;
          for (const change of changes) {
            const { seq, op, record } = await sequenceChange(
              change,
              txSequenceAllocation,
              txDb,
              txChangeTracking,
            );
            mutationLatestSeq = Math.max(mutationLatestSeq, seq);
            mutationResourceSeqs[change.resource] = Math.max(
              mutationResourceSeqs[change.resource] || 0,
              seq,
            );
            recorded.push({ serverSeq: seq, resource: change.resource, id: change.id, op, record, notificationTarget });
          }
          // DATA-41: the mutation is one write: each record it changes gets
          // one revision, on its last change row. Inside the transaction a
          // failure rolls the whole write back (no retry in an aborted one).
          await recordWriteChangesWithRetry(txChangeTracking, recorded, txDb, 2, logger);
          mutationRevision = await postWriteRevision(mut, txDb, recorded, true);
          if (txStore) {
            // A store may log and swallow a failed write; the mutation must
            // not commit without its result, so read it back. Either failure
            // leaves nothing written: retryable, and not stored.
            try {
              await txStore.set(mut.clientId, mut.mutationId, successResult(mut, mutationRevision));
              if (!(await txStore.get(mut.clientId, mut.mutationId))?.ok) {
                throw new Error("The mutation result could not be stored with the write");
              }
            } catch (error) {
              throw commitEventsUnavailable(error, useCommitEventFence);
            }
            storedWithWrite = true;
          }
        });
        sequenceAllocation.initialBatchAllocated = txSequenceAllocation.initialBatchAllocated;
        sequenceAllocation.pool = txSequenceAllocation.pool;
        latestSeq = Math.max(latestSeq, mutationLatestSeq);
        for (const [resource, seq] of Object.entries(mutationResourceSeqs)) {
          resourceSeqs[resource] = Math.max(resourceSeqs[resource] || 0, seq);
        }
        for (const change of mutationRecorded) {
          try {
            onChange?.(change.serverSeq, namespace, change.notificationTarget ?? change);
          } catch (error) {
            // The transaction has already committed; notification failures
            // must not report the durable mutation as rolled back.
            logger?.error("Push change notification failed", {
              error: String(error),
              operation: "push.onChange",
              resource: mut.resource,
            });
          }
        }
        mutationSucceeded = true;
      } catch (err: any) {
        try {
          if (err instanceof NamespaceEraseFenceError) {
            await recordMutationFailure(mut, err.code, err.message, "$", { remember: false, retryable: err.retryable });
          } else if (err?.__opFailed) {
            await recordMutationFailure(mut, err.code, err.message, err.path);
          } else if (isCommitEventsUnavailable(err)) {
            // DATA-54: the commit-event fence could not be taken, or the
            // result not be stored with the write, so nothing was written; retryable and not stored for idempotency.
            logger?.error(useCommitEventFence ? "Push commit-event fence unavailable" : "Push receipt unavailable", { error: formatUnknownError(err), operation: "push.transaction", resource: mut.resource });
            await recordMutationFailure(mut, "MUTATION_FAILED", err.message, `mutations[${mut.mutationId}]`, {
              remember: false,
            });
          } else if (isCommitEventsInvalid(err)) {
            // DATA-54: a commit-event refusal inside the write (a cascade
            // the database would finish without events, say) rolled it back.
            // It holds until the data or deployment changes, so it is not
            // retryable as it stands and is not stored for idempotency.
            logger?.error("Push commit-event refusal", { error: formatUnknownError(err), operation: "push.transaction", resource: mut.resource, ...commitEventsLogDiagnostics(err) });
            await recordMutationFailure(mut, "MUTATION_FAILED", err.message, `mutations[${mut.mutationId}]`, {
              remember: false,
              retryable: false,
            });
          } else {
            logger?.error("Push atomic mutation failed", { error: formatUnknownError(err), operation: "push.transaction", resource: mut.resource });
            await recordMutationFailure(mut, "MUTATION_FAILED", "Mutation failed", `mutations[${mut.mutationId}]`);
          }
        } finally {
          if (mut.operation === "unshare") {
            await reconcilePermissionDirectoryAfterSettlement(true);
          }
        }
      }

      if (mutationSucceeded && txReplay && txReceiptConflict) {
        await reconcilePermissionDirectoryAfterSettlement(true);
        errors.push({ mutationId: mut.mutationId, code: "CONFLICT", message: "Mutation receipt does not match the requested record", path: "mutationId", retryable: false });
      } else if (mutationSucceeded && txReplay) {
        // The transaction wrote nothing but the fence.
        await reconcilePermissionDirectoryAfterSettlement(true);
        replayStoredResult(mut, txReplay);
      } else if (mutationSucceeded) {
        noteBatchRevisions(mutationRecorded);
        await removeGrantsAfterDelete(mutationRecorded.length > 0);
        await reconcilePermissionDirectoryAfterSettlement(true);
        await recordMutationSuccess(mut, mutationRevision, storedWithWrite);
      }
    } else {
      if (captureDeletes) {
        // DATA-54: the commit events of a write that can remove a watched
        // row (any delete, or an unrelate of a watched join table) must
        // commit with it, which needs a transaction. Refuse before any
        // statement. Not stored for idempotency (as on /mutation): the
        // adapter or plugin may change before a retry, which must then
        // apply the write.
        await recordMutationFailure(mut, "DFQL_UNSUPPORTED", COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE, "operation", {
          remember: false,
        });
        continue;
      }
      // Non-transaction path: execute operation, then record changes separately (best-effort)
      const writeDb = withWriteEvidence(withCommitEvents(db, commitEvents, namespace, false), false);
      let opResult: ExecuteMutationResult;
      let failedShareCompensationDeferred = false;
      try {
        if (multiRegionRuntime && mut.operation === "share") {
          // With no transaction available, persist the reconciliation task
          // before the grant. A task for a failed operation safely drains as
          // a no-op; a committed grant can never lose its only retry record.
          permissionDirectoryTaskId = await enqueuePermissionDirectorySync(
            db,
            mut,
            namespace,
            multiRegionRuntime.regionId,
            { pending: true },
          );
        }
        opResult = await executeMutationOp(mut, writeDb);
      } catch (error) {
        const failedShareCompensation = getFailedShareCompensation(error);
        if (
          failedShareCompensation &&
          permissionDirectoryTaskId &&
          multiRegionRuntime
        ) {
          permissionDirectoryTaskId = await deferFailedShareCompensation(
            db,
            permissionDirectoryTaskId,
            mut,
            failedShareCompensation.snapshot,
            failedShareCompensation.error,
            namespace,
            multiRegionRuntime.regionId,
          );
          failedShareCompensationDeferred = true;
        }
        logger?.error("Push operation failed", { error: String(error), operation: mut.operation, resource: mut.resource, id: mut.id });
        opResult = {
          ok: false,
          code: "MUTATION_FAILED",
          message: "Mutation failed",
          path: `mutations[${mut.mutationId}]`,
        };
      }

      if (opResult.ok) {
        // Record changes (non-atomic — best-effort with retry)
        const changes = opResult.changes;
        let changeTrackingFailed = false;
        let mutationRevision: DatafnPushRevision | undefined;
        try {
          const entries: ChangeEntryInput[] = [];
          const sequenced = new Set<ChangeEntryInput>();
          let sequencingFailure: { error: unknown } | undefined;
          for (const change of changes) {
            try {
              // Changes after a failed one are not sequenced: a sequence taken
              // later could follow a concurrent foreign change in the cursors.
              if (sequencingFailure) throw sequencingFailure.error;
              const { seq, op, record } = await sequenceChange(change, sequenceAllocation, db);
              const entry = { serverSeq: seq, resource: change.resource, id: change.id, op, record, notificationTarget };
              entries.push(entry);
              sequenced.add(entry);
            } catch (error) {
              // DATA-41: the write has committed. The changes already
              // sequenced are recorded, and a change left without a sequence
              // still raises its record's revision, before the failure is
              // reported.
              sequencingFailure ??= { error };
              entries.push({ serverSeq: 0, resource: change.resource, id: change.id, op: change.op, record: change.record });
            }
          }
          // DATA-41: revisions and change rows are retried on these entries,
          // never replaying the write. The cursors cover only stored changes.
          const recorded: ChangeEntryInput[] = [];
          recordingAttempted = true;
          await recordWriteChangesWithRetry(changeTracking, entries, writeDb, 2, logger, {
            record: sequenced,
            onRecorded: (entry) => {
              recorded.push(entry);
              latestSeq = Math.max(latestSeq, entry.serverSeq);
              resourceSeqs[entry.resource] = Math.max(resourceSeqs[entry.resource] || 0, entry.serverSeq);
            },
          });
          if (sequencingFailure) throw sequencingFailure.error;
          noteBatchRevisions(recorded);
          mutationRevision = await postWriteRevision(mut, db, recorded, false);
        } catch (error) {
          logger?.error("Change tracking failed in push after retries", { error: String(error), operation: "push.changeTracking" });
          changeTrackingFailed = true;
        }

        await removeGrantsAfterDelete(changes.length > 0);
        await reconcilePermissionDirectoryAfterSettlement(true);
        if (changeTrackingFailed) {
          await recordMutationFailure(mut, "INTERNAL", "Change tracking failed", "$");
        } else {
          await recordMutationSuccess(mut, mutationRevision);
        }
      } else {
        if (mut.operation === "share" && !failedShareCompensationDeferred) {
          if (permissionDirectoryTaskId) {
            const discarded = await discardPermissionDirectorySync(
              db,
              permissionDirectoryTaskId,
            )
              .catch((error) => {
                logger?.error("Push failed-share directory task could not be discarded", {
                  error: String(error),
                  operation: mut.operation,
                  resource: mut.resource,
                  taskId: permissionDirectoryTaskId,
                });
                return false;
              });
            permissionDirectoryTaskId = discarded || !multiRegionRuntime
              ? null
              : await enqueuePermissionDirectorySyncDurably(
                  db,
                  mut,
                  namespace,
                  multiRegionRuntime.regionId,
                );
            if (permissionDirectoryTaskId) {
              await reconcilePermissionDirectoryAfterSettlement();
            }
          }
        } else {
          await reconcilePermissionDirectoryAfterSettlement(
            mut.operation === "unshare",
          );
        }
        await recordMutationFailure(mut, opResult.code, opResult.message, opResult.path);
      }
    }
  }

  // Retrieve latest cursor if not updated during loop (e.g. all deduped or empty).
  // DATA-41: when a write's changes were sent but none was stored, the
  // allocator's current value is not this push's progress: keep the cursor
  // this push started from, so concurrent foreign changes stay pullable.
  if (latestSeq === 0) {
    latestSeq = recordingAttempted ? cursorBeforeSeq : await changeTracking.getCurrentServerSeq();
  }

  // Build per-resource cursors map for client to advance per-table cursors (FIX-B)
  const cursors: Record<string, string> = {};
  for (const [resource, seq] of Object.entries(resourceSeqs)) {
    cursors[resource] = String(seq);
  }

  return {
    ok: errors.length === 0,
    applied,
    errors,
    cursor: String(latestSeq),
    cursorBefore: String(cursorBeforeSeq),
    cursors,
    ...(Object.keys(revisions).length > 0 ? { revisions: await settledRevisions() } : {}),
  };
}

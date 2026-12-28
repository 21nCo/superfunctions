/**
 * Transaction execution logic
 */

import type { DatafnErrorCode, DatafnSchema, DatafnPlugin } from "../core-types.js";
import type { Adapter } from "@superfunctions/db";
import { scopeKvReads } from "../kv-key-access.js";
import type { IdempotencyStore } from "./idempotency.js";
import type { DFQLMutation } from "./mutation/dfql.js";
import type { SequenceStore } from "./sync/sequence-store.js";
import {
  executeMutation,
  searchRevisionPolicy,
  tryUpdateSearchIndex,
  updatesSearchIndex,
} from "./mutation/execute.js";
import { commitEventsWriteMayDelete } from "./mutation/relations.js";
import { executeQuery } from "./query/execute.js";
import { DatafnExecutionError } from "./errors.js";
import { DbDataStore } from "./db-store.js";
import { ChangeTrackingService } from "./sync/change-tracking.js";
import type { DatafnLogger } from "../logger.js";
import type { SearchProvider } from "../search-provider.js";
import { getDatafnMultiRegionRuntimeConfig } from "../plugins/multi-region.js";
import {
  COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
  COMMIT_EVENTS_UNAVAILABLE_MESSAGE,
  assertCommitEventDeleteSupport,
  ensureCommitEventTables,
  getDatafnCommitEventsConfig,
  commitEventsLogDiagnostics,
  isCommitEventsInvalid,
  isCommitEventsUnavailable,
  canProtectCommitEventDeletes,
  runCommitEventTransaction,
  supportsCommitEventTransactions,
} from "./commit-events.js";
import { NamespaceEraseFenceError, prepareNamespaceWriteFence } from "../namespace-erase-state.js";
import {
  drainPermissionDirectorySync,
  enqueuePermissionDirectorySync,
  ensurePermissionDirectoryOutbox,
  markPermissionDirectorySyncReady,
} from "./mutation/permission-directory-outbox.js";

export interface TransactStep {
  query?: any;
  mutation?: DFQLMutation;
}

export interface TransactResult {
  ok: boolean;
  result?: {
    ok: boolean;
    results: Array<any>;
    error?: {
      code: DatafnErrorCode;
      message: string;
    };
  };
  error?: {
    code: DatafnErrorCode;
    message: string;
    details?: any;
  };
}

function eraseFenceFailure(error: NamespaceEraseFenceError): TransactResult {
  return {
    ok: false,
    error: { code: error.code, message: error.message, details: { path: "$", retryable: error.retryable } },
  };
}

/**
 * Execute a transaction (sequence of mutations/queries) as an atomic unit.
 *
 * Precondition (DATA-41): the caller has created `__datafn_revisions` (the
 * /transact route runs ensureRevisionsTable first), since creating it inside
 * the open transaction would abort it on PostgreSQL.
 */
export async function executeTransaction(
  request: { atomic?: boolean; steps: TransactStep[] },
  schema: DatafnSchema,
  db: Adapter,
  idempotencyStore: IdempotencyStore,
  limits: { maxTransactSteps?: number } | undefined,
  namespace: string,
  actorId: string | undefined,
  sequenceStore: SequenceStore | undefined,
  plugins: DatafnPlugin[] = [],
  logger?: DatafnLogger,
  allowUnknownResources = true,
  kvReadIds?: ReadonlySet<string>,
  searchProvider?: SearchProvider,
): Promise<TransactResult> {
  const steps = request.steps;
  const isAtomic = request.atomic !== false; // Default true
  const hasMutations = steps.some((step) => Boolean(step.mutation));
  const hasTransaction = supportsCommitEventTransactions(db);
  const commitEvents = getDatafnCommitEventsConfig(plugins);
  const captureDeletes = !!commitEvents && isAtomic && steps.some(({ mutation }) =>
    mutation && commitEventsWriteMayDelete(schema, commitEvents, mutation)
  );
  if (isAtomic && hasMutations &&
    (db.capabilities?.transactions?.supported === false || (captureDeletes && !hasTransaction))) {
    // Adapters that declare no transactions (Drizzle on SQLite and Cloudflare
    // D1) cannot roll back, so sequential execution could apply some steps and
    // not others. Refuse before anything, including directory work, is written.
    return {
      ok: false,
      error: {
        code: "DFQL_UNSUPPORTED",
        message: captureDeletes
          ? COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE
          : "Atomic transact with mutations requires database transactions, which this adapter does not support; send atomic: false to apply steps one at a time",
        details: { path: "atomic" },
      },
    };
  }
  const multiRegionRuntime = getDatafnMultiRegionRuntimeConfig(plugins);
  const useCommitEventFence = !!commitEvents && canProtectCommitEventDeletes(db) &&
    (captureDeletes || steps.some(({ mutation }) => mutation && mutation.operation !== "unrelate"));
  if (captureDeletes) {
    try {
      assertCommitEventDeleteSupport(db);
    } catch (error) {
      if (!isCommitEventsInvalid(error)) throw error;
      return { ok: false, error: { code: "INTERNAL", message: error.message, details: { path: "$", retryable: false } } };
    }
  }
  const needsPermissionDirectoryOutbox = Boolean(
    hasMutations &&
    multiRegionRuntime &&
    steps.some((step) =>
      step.mutation?.operation === "share" ||
      step.mutation?.operation === "unshare"
    ),
  );
  const prequeuedUnshareTaskIds: string[] = [];
  const prequeuedUnshareTasks = new Map<DFQLMutation, string>();
  const prequeuedUnshareMutationsByTaskId = new Map<string, DFQLMutation>();
  let eraseFence: Awaited<ReturnType<typeof prepareNamespaceWriteFence>>;
  try {
    if (isAtomic && hasTransaction && hasMutations) eraseFence = await prepareNamespaceWriteFence(db, namespace);
    if (needsPermissionDirectoryOutbox) {
      // Sequential steps are marked insideTransaction to avoid nested database
      // transactions, so durable DDL must also be initialized up front there.
      await ensurePermissionDirectoryOutbox(db);
    }
    if (multiRegionRuntime) {
      for (const step of steps) {
        if (step.mutation?.operation !== "unshare") continue;
        // Atomic unshare removes the external grant before its transaction
        // settles. Queue repair on the outer adapter before entering the
        // transaction so enqueue failure aborts before invalidation.
        const taskId = await enqueuePermissionDirectorySync(
          db,
          step.mutation,
          namespace,
          multiRegionRuntime.regionId,
          { pending: true },
        );
        prequeuedUnshareTaskIds.push(taskId);
        prequeuedUnshareTasks.set(step.mutation, taskId);
        prequeuedUnshareMutationsByTaskId.set(taskId, step.mutation);
      }
    }
  } catch (error: any) {
    if (error instanceof NamespaceEraseFenceError) return eraseFenceFailure(error);
    if (multiRegionRuntime) {
      // A later enqueue can fail after earlier pending tasks started renewable
      // owner leases. Release every task already created without waiting on an
      // external directory. They remain durable and immediately eligible for
      // the regular background reconciler.
      const releases = await Promise.allSettled(prequeuedUnshareTaskIds.map(async (taskId) => {
        const release = await markPermissionDirectorySyncReady(db, taskId);
        if (release === "ownership-lost") {
          await enqueuePermissionDirectorySync(
            db,
            prequeuedUnshareMutationsByTaskId.get(taskId)!,
            namespace,
            multiRegionRuntime.regionId,
          );
        }
      }));
      releases.forEach((release, index) => {
        if (release.status === "rejected") {
          logger?.error("Permission directory task release deferred", {
            error: String(release.reason),
            operation: "permission-directory",
            taskId: prequeuedUnshareTaskIds[index],
          });
        }
      });
    }
    logger?.error("Transaction setup failed", { error: String(error), operation: "transact" });
    return {
      ok: false,
      error: {
        code: "INTERNAL",
        message: "Transaction failed",
        details: { path: "$" },
      },
    };
  }

  // SRV-012: Step limit check moved to route handler; skip duplicate check here
  // (createTransactHandler validates before calling executeTransaction)

  const results: Array<any> = [];
  const changeTracking = new ChangeTrackingService(db, namespace, sequenceStore);
  changeTracking.useRevisionsOf(schema);
  type DeferredPermissionDirectorySync = (
    committedDb: Adapter,
  ) => Promise<void>;
  const drainPrequeuedUnshareTasks = async () => {
    if (!multiRegionRuntime) return;
    for (const taskId of prequeuedUnshareTaskIds) {
      try {
        await drainPermissionDirectorySync(
          db,
          taskId,
          multiRegionRuntime,
          logger,
        );
      } catch (error) {
        // The task is already durable. Startup/interval draining owns retry.
        logger?.error("Prequeued unshare reconciliation deferred", {
          error: String(error),
          operation: "permission-directory",
          taskId,
        });
      }
    }
  };

  // Once the steps' writes have settled, send the search provider the state
  // of each record a successful step wrote, once per record.
  const updateSearchAfterSettlement = async () => {
    if (!searchProvider) return;
    const written = new Map<string, { mutation: DFQLMutation; versioned: boolean; hasRevisionField: boolean }>();
    steps.forEach(({ mutation }, index) => {
      const result = results[index];
      if (!mutation || !result?.ok || !updatesSearchIndex(mutation)) return;
      const policy = searchRevisionPolicy(schema, mutation.resource);
      // A replayed step wrote nothing now. With revisions its update repairs
      // an index the first attempt did not reach; without them it could only
      // overwrite a newer update.
      if (result.deduped && !policy.versioned) return;
      written.set(JSON.stringify([mutation.resource, mutation.id]), { mutation, ...policy });
    });
    for (const { mutation, versioned, hasRevisionField } of written.values()) {
      // An empty snapshot makes the update read the committed row and revision.
      await tryUpdateSearchIndex(
        searchProvider, mutation, db, namespace, versioned ? {} : undefined, hasRevisionField, logger, multiRegionRuntime, true,
      );
    }
  };

  // Helper to execute a single step
  const executeStep = async (
    step: TransactStep,
    stepDb: Adapter,
    deferredPermissionDirectorySyncs?: DeferredPermissionDirectorySync[],
    insideDatabaseTransaction = false,
  ) => {
    if (step.query) {
      // Create store for query
      const store = await DbDataStore.forQuery(
        scopeKvReads(stepDb, kvReadIds),
        step.query,
        schema,
        namespace,
        undefined,
        logger,
        actorId,
        allowUnknownResources,
      );
      // Execute query
      try {
        return executeQuery(step.query, schema, store);
      } catch (error) {
        // The in-memory evaluator can throw a plain DFQL validation error.
        // Translate it here, after the adapter reads, to keep driver errors out.
        if (error && typeof error === "object" && "code" in error &&
            (error.code === "DFQL_INVALID" || error.code === "DFQL_UNSUPPORTED") &&
            "message" in error && typeof error.message === "string") {
          return { ok: false, error: { code: error.code, message: error.message } };
        }
        throw error;
      }
    } else if (step.mutation) {
      const stepIdempotencyStore =
        idempotencyStore.withDb?.(stepDb) ?? idempotencyStore;
      if (eraseFence && insideDatabaseTransaction && step.mutation.clientId && step.mutation.mutationId) {
        await stepIdempotencyStore.verifyWriteTransaction?.();
      }
      // Execute mutation
      const mutationResult = await executeMutation(
        step.mutation,
        schema,
        stepDb,
        stepIdempotencyStore,
        changeTracking,
        plugins,
        namespace,
        actorId,
        logger,
        undefined,
        insideDatabaseTransaction,
        insideDatabaseTransaction && deferredPermissionDirectorySyncs
          ? (sync) => deferredPermissionDirectorySyncs.push(sync)
          : undefined,
        prequeuedUnshareTasks.get(step.mutation),
        kvReadIds !== undefined,
      );
      // Expose the first error as a top-level `.error` property so that
      // transact callers can access result.results[i].error.code directly
      // (in addition to the standard errors[] array).
      if (!mutationResult.ok && mutationResult.errors?.length > 0) {
        const e = mutationResult.errors[0];
        return {
          ...mutationResult,
          error: { code: e.code, message: e.message, path: e.path },
        };
      }
      return mutationResult;
    }
    return null; // Should not happen due to validation
  };

  // Read-only atomic transacts on adapters without transactions run below;
  // there is nothing to roll back.
  if (isAtomic && hasTransaction) {
    // REL-001: Atomic execution with DB transaction support
    const deferredPermissionDirectorySyncs: DeferredPermissionDirectorySync[] = [];
    const reconcilePermissionDirectoryAfterSettlement = async () => {
      await drainPrequeuedUnshareTasks();
      for (const sync of deferredPermissionDirectorySyncs) {
        try {
          await sync(db);
        } catch (error) {
          logger?.error("Permission directory reconciliation failed after settlement", {
            error: String(error),
            operation: "permission-directory",
          });
        }
      }
    };
    try {
      if (hasMutations) {
        // Initialize durable mutation storage on the outer adapter. Some
        // databases implicitly commit DDL, so table creation must never occur
        // after the atomic transaction has begun. Read-only transactions do
        // not need these tables and must not perform mutation-side DDL.
        await idempotencyStore.ensureReady?.();
        await changeTracking.ensureReady();
        // DATA-41: every write inside raises a revision, so its table too.
        await changeTracking.ensureRevisionsReady();
        if (useCommitEventFence) await ensureCommitEventTables(db, namespace);
      }
      const fenceNamespace = useCommitEventFence ? namespace : undefined;
      await runCommitEventTransaction(db, { captureDeletes, fenceNamespace, eraseFence }, async (tx) => {
        deferredPermissionDirectorySyncs.length = 0;
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const result = await executeStep(
            step,
            tx,
            deferredPermissionDirectorySyncs,
            true,
          );
          results.push(result);

          if (!(result && "ok" in result && result.ok === false)) continue;
          // REL-003: Annotate all prior ok results as rolled back
          for (let j = 0; j < i; j++) {
            const priorResult = results[j];
            if (priorResult && typeof priorResult === "object" && priorResult.ok) {
              // DATA-41: a rolled-back step committed no revision.
              const { rev: _uncommitted, ...rolledBackResult } = priorResult as { rev?: number } & Record<string, unknown>;
              results[j] = {
                ok: false,
                rolledBack: true,
                result: rolledBackResult,
              };
            }
          }
          // Rollback by throwing — the transaction callback will abort
          throw { __transactionFailed: true, stepIndex: i };
        }
      });
      await reconcilePermissionDirectoryAfterSettlement();
      await updateSearchAfterSettlement();
      // If we got here, commit happened — TV-REL-006: no rolledBack field
      return { ok: true, result: { ok: true, results } };
    } catch (error: any) {
      if (error instanceof NamespaceEraseFenceError) {
        await drainPrequeuedUnshareTasks();
        return eraseFenceFailure(error);
      }
      if (error && error.__transactionFailed) {
        // Unshare invalidates the external directory before deleting the
        // database grant. A rollback restores the database row, so reconcile
        // again against settled state to compensate the external deletion.
        await reconcilePermissionDirectoryAfterSettlement();
        // REL-003: Application-level step failure — results already annotated
        return {
          ok: true,
          result: {
            ok: false,
            results,
            error: {
              code: "TRANSACTION_ROLLED_BACK",
              message: `Step ${error.stepIndex} failed; all steps rolled back`,
            },
          },
        };
      }
      // DATA-54: a commit-event fence that could not be taken wrote
      // nothing (the steps' idempotency records rolled back with it), so
      // the request is retryable as it stands.
      if (isCommitEventsUnavailable(error)) {
        await reconcilePermissionDirectoryAfterSettlement();
        logger?.error("Transaction failed", { error: String(error), operation: "transact" });
        return {
          ok: false,
          error: {
            code: "INTERNAL",
            message: COMMIT_EVENTS_UNAVAILABLE_MESSAGE,
            details: { path: "$", retryable: true },
          },
        };
      }
      // DATA-54: a commit-event configuration refusal (a non-InnoDB
      // commit-event table, say) wrote nothing either. It is not retryable
      // as the deployment stands, so it reports its own message, naming
      // the table and engine; after the fix the same request applies.
      if (isCommitEventsInvalid(error)) {
        await reconcilePermissionDirectoryAfterSettlement();
        logger?.error("Transaction failed", { error: String(error), operation: "transact", ...commitEventsLogDiagnostics(error) });
        return {
          ok: false,
          error: {
            code: "INTERNAL",
            message: error.message,
            details: { path: "$", retryable: false },
          },
        };
      }
      // REL-001: Check if the adapter's transaction method signals "not supported"
      // (e.g., memory adapter has transaction() but it throws "not supported")
      // In that case, fall through to sequential execution
      const msg = error?.message || "";
      if (!eraseFence && !captureDeletes && (msg.includes("not supported") || msg.includes("not implemented"))) {
        results.length = 0; // Clear any partial results
        // Fall through to sequential execution below
      } else {
        await reconcilePermissionDirectoryAfterSettlement();
        logger?.error("Transaction failed", { error: String(error), operation: "transact" });
        // DB-level error (serialization, timeout, constraint) → INTERNAL error
        // NEVER fall through to sequential execution when adapter HAS transaction support
        return {
          ok: false,
          error: {
            code: "INTERNAL",
            message: "Transaction failed",
            details: { path: "$" },
          },
        };
      }
    }
  }

  // Sequential execution: ONLY when db.transaction is undefined (memory adapter)
  // REL-001: This branch is selected only when transactional adapters are unavailable
  // EXE-004: Query result cache within transaction scope (invalidated on mutation)
  const queryCache = new Map<string, any>();
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    try {
      let result: any;
      if (step.query) {
        // EXE-004: Check cache before executing query
        const cacheKey = JSON.stringify(step.query);
        if (queryCache.has(cacheKey)) {
          result = queryCache.get(cacheKey);
        } else {
          result = await executeStep(step, db);
          queryCache.set(cacheKey, result);
        }
      } else {
        result = await executeStep(step, db);
        // EXE-004: Invalidate query cache on mutation (resource-specific)
        if (step.mutation?.resource) {
          for (const key of queryCache.keys()) {
            if (key.includes(`"${step.mutation.resource}"`)) {
              queryCache.delete(key);
            }
          }
        }
      }
      results.push(result);

      if (isAtomic && result?.ok === false) {
        await drainPrequeuedUnshareTasks();
        await updateSearchAfterSettlement();
        return { ok: true, result: { ok: false, results } };
      }
    } catch (e: any) {
      // EXE-003: Include step context in error log
      logger?.error("Transact step error", {
        step: i,
        operation: step.mutation ? `mutation:${step.mutation.operation}` : "query",
        resource: step.mutation?.resource ?? step.query?.resource ?? "?",
        error: String(e?.message || e),
      });
      // Map to an error result
      const clientError = e instanceof DatafnExecutionError && e.code !== "INTERNAL"
        ? { code: e.code, message: e.message }
        : { code: "INTERNAL", message: "Internal error" };
      results.push({
        ok: false,
        error: clientError,
      });
      if (isAtomic) {
        await drainPrequeuedUnshareTasks();
        await updateSearchAfterSettlement();
        return { ok: true, result: { ok: false, results } };
      }
    }
  }

  // Check for any failures in results
  const anyFailed = results.some(r => {
    if (r == null) return false;
    if (typeof r === 'object' && 'ok' in r) return !r.ok;
    return false;
  });

  await drainPrequeuedUnshareTasks();
  await updateSearchAfterSettlement();
  return { ok: true, result: { ok: !anyFailed, results } };
}

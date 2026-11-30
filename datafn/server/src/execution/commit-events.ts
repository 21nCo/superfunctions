/**
 * DATA-54: durable commit events.
 *
 * A host installs `datafnCommitEventsPlugin` to learn about permanent deletes
 * of chosen resources. Its `onDelete` hook runs inside the deleting write's
 * database transaction and may call `enqueueCommitEvent`, which inserts the
 * event in that same transaction: a rolled-back write leaves no event, and a
 * committed one always has its event. A worker then calls
 * `drainCommitEvents` to claim due events (with a generation fence and a
 * lease), ask the application's `resolve` to recheck ownership and
 * references inside a transaction that holds the namespace's commit-event
 * fence, record the decision durably, and hand authorized events to the
 * application's idempotent `deliver`.
 *
 * DataFn stores no file or object semantics: the mapping from a record to an
 * external object, the reference check and the external call all stay with
 * the application.
 */
import { createHash, randomUUID } from "crypto";
import { endpointList, findRelationMatch, getRelationJoinTableName, normalizeRelationPayload } from "@datafn/core";
import type { Adapter } from "@superfunctions/db";

import type { DatafnPlugin, DatafnRelationSchema, DatafnSchema } from "../core-types.js";
import type { DatafnLogger } from "../logger.js";
import { adapterIdentity, ensureInternalTable, registerAdapterWrapper } from "./internal-tables.js";

export const COMMIT_EVENT_OUTBOX_TABLE = "__datafn_commit_events";
export const COMMIT_EVENT_FENCE_TABLE = "__datafn_commit_event_fences";

export const DATAFN_COMMIT_EVENTS_CAPABILITY = Symbol.for("datafn.commit-events");

const DEFAULT_DRAIN_LIMIT = 50;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 5 * 60 * 1000;
const MAX_EVENT_TYPE_LENGTH = 200;
const MAX_ERROR_LENGTH = 1_000;
/** The longest lease, retry delay or defer DataFn schedules: ten years, well inside the Date range. */
export const MAX_COMMIT_EVENT_DELAY_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/**
 * The exact key of a namespace in the commit-event tables: the lowercase hex
 * SHA-256 of its UTF-8 bytes. The outbox's `namespace_key` column and the
 * fence rows' `id` hold it, and every scan, claim and fence compares it, so
 * no database collation (case, accent, width or trailing-space folding) can
 * match one namespace's rows for another. The `namespace` columns keep the
 * text for callbacks and diagnostics. An application taking fences or
 * cleaning up rows with raw SQL uses this key.
 *
 * A namespace that is not well-formed UTF-16 (a lone surrogate) has no exact
 * UTF-8 encoding, so it would share a key with another namespace; it throws
 * DATAFN_COMMIT_EVENTS_INVALID instead.
 */
export function commitEventNamespaceKey(namespace: string): string {
  if (typeof namespace !== "string" || LONE_SURROGATE.test(namespace)) {
    invalid("a commit event namespace must be a well-formed string (no lone surrogates)");
  }
  return createHash("sha256").update(namespace, "utf8").digest("hex");
}

/** With the u flag a surrogate pair is one code point, so this matches only a lone surrogate. */
const LONE_SURROGATE = /\p{Surrogate}/u;

export type CommitEventJson =
  | null
  | boolean
  | number
  | string
  | CommitEventJson[]
  | { [key: string]: CommitEventJson };

/** An event a hook asks DataFn to persist with the write. */
export interface CommitEventInput {
  /** Application-defined event type, such as "attachment.object-orphaned". */
  type: string;
  /** JSON data the resolver and sink need, such as the object key. */
  payload?: CommitEventJson;
}

export interface CommitDeleteContext {
  /** The DataFn namespace of the write. */
  namespace: string;
  resource: string;
  id: string;
  /** The row as it was stored just before the delete, read in the deleting transaction. */
  record: Record<string, unknown>;
  /**
   * Persists `event` in the deleting write's transaction and returns its
   * stable id. A rolled-back write discards it. Usable while the hook runs:
   * for a synchronous hook, until it returns; for an async hook, until DataFn
   * observes its promise settle. A later call rejects and stores nothing.
   * Call it from the hook's own code: a microtask an async hook queued may
   * still run before that point (and is then stored with the write), but a
   * timer or event callback, or a synchronous hook's microtask, is too late.
   */
  enqueueCommitEvent(event: CommitEventInput): Promise<string>;
}

export interface DatafnCommitEventsConfig {
  /** Resources whose permanent deletes call `onDelete`. Trash and archive are not deletes. */
  resources: readonly string[];
  /**
   * Runs inside the deleting write's database transaction, once for each
   * record of a watched resource the write deletes (cascades included). It
   * must not call external services: a throw rolls the write back.
   */
  onDelete(context: CommitDeleteContext): void | Promise<void>;
}

export type DatafnCommitEventsPlugin = DatafnPlugin & {
  readonly [DATAFN_COMMIT_EVENTS_CAPABILITY]: DatafnCommitEventsConfig;
};

export type DatafnCommitEventsErrorCode =
  | "DATAFN_COMMIT_EVENTS_INVALID"
  | "DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS"
  | "DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER"
  | "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH"
  | "DATAFN_COMMIT_EVENTS_UNAVAILABLE";

export class DatafnCommitEventsError extends Error {
  readonly code: DatafnCommitEventsErrorCode;
  /**
   * The underlying failure, when there is one. Not enumerable (as on a
   * native Error), so serializing the error does not include it.
   */
  declare readonly cause?: unknown;
  /**
   * Operator-only details (row ids the caller may not see): written to the
   * server's logs, never to a client response, a client error or an event.
   * Not enumerable, so serializing the error does not include them.
   */
  declare readonly diagnostics?: Readonly<Record<string, unknown>>;

  constructor(
    code: DatafnCommitEventsErrorCode,
    message: string,
    options?: { cause?: unknown; diagnostics?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "DatafnCommitEventsError";
    this.code = code;
    if (options && "cause" in options) {
      Object.defineProperty(this, "cause", { value: options.cause, enumerable: false });
    }
    if (options?.diagnostics) {
      Object.defineProperty(this, "diagnostics", { value: Object.freeze({ ...options.diagnostics }), enumerable: false });
    }
  }
}

/** The operator-only details of a commit-event error, for a server log entry's context (empty otherwise). */
export function commitEventsLogDiagnostics(error: unknown): { diagnostics?: Readonly<Record<string, unknown>> } {
  return error instanceof DatafnCommitEventsError && error.diagnostics ? { diagnostics: error.diagnostics } : {};
}

/** The message a write gets when it could not prepare or take its commit-event fence, or store its event or result. */
export const COMMIT_EVENTS_UNAVAILABLE_MESSAGE =
  "The write could not prepare or take its commit-event fence, or store its commit event or result; retry it";

/**
 * A failure to create the commit-event tables or fence row, to take the
 * fence (a lock wait that ends in a serialization failure or deadlock under
 * PostgreSQL REPEATABLE READ or SERIALIZABLE, say), or of the database
 * statement that stores or reads back a commit event or the write's result
 * in its transaction (a deadlock, lock-wait timeout or lost connection).
 * Nothing was written: the write reports it as retryable and does not store
 * it for idempotency.
 */
export function commitEventsUnavailable(error: unknown): DatafnCommitEventsError {
  if (error instanceof DatafnCommitEventsError && error.code === "DATAFN_COMMIT_EVENTS_UNAVAILABLE") return error;
  return new DatafnCommitEventsError(
    "DATAFN_COMMIT_EVENTS_UNAVAILABLE",
    `${COMMIT_EVENTS_UNAVAILABLE_MESSAGE}: ${String(error)}`,
    { cause: error },
  );
}

/** Whether `error` is a commit-event fence or bootstrap failure, which a retry of the write may not hit. */
export function isCommitEventsUnavailable(error: unknown): boolean {
  return error instanceof DatafnCommitEventsError && error.code === "DATAFN_COMMIT_EVENTS_UNAVAILABLE";
}

/**
 * Whether `error` is a commit-event configuration refusal (a commit-event
 * table on a non-transactional MySQL engine, a namespace commit events cannot
 * key, a hook misuse, or a commit-event column that does not store what was
 * written). Nothing was written, and the refusal holds only until the
 * deployment or hook is fixed, so a write reports its message as not
 * retryable and does not store it for idempotency: a replay after the fix
 * applies the write.
 */
export function isCommitEventsInvalid(error: unknown): error is DatafnCommitEventsError {
  return error instanceof DatafnCommitEventsError &&
    (error.code === "DATAFN_COMMIT_EVENTS_INVALID" || error.code === "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH");
}

/** Answered by an adapter `withCommitEvents` wrapped (and by wrappers that forward it). */
const COMMIT_EVENTS_WRAPPED = Symbol.for("datafn.commitEvents.wrapped");

/** Whether the write running on `db` reports watched deletes to commit events. */
export function hasCommitEvents(db: Adapter): boolean {
  return (db as unknown as Record<symbol, unknown>)[COMMIT_EVENTS_WRAPPED] === true;
}

/**
 * Refuses a cascade delete that reached `resource` `id` again through a
 * relation the database also cascades (a reference cycle): deleting a later
 * row would make the database remove that still-pending row, and the rows a
 * database cascade removes from there, without a commit event (and without
 * DataFn reading them). Thrown inside the write's transaction, so nothing it
 * deleted commits; not stored for idempotency, so the same write applies
 * once the cycle is broken.
 *
 * The row can be a descendant the caller never named (or may not read), so
 * the message names only the resource and relation; the row's id is kept in
 * the error's operator-only diagnostics, which only the server's logs show.
 */
export function commitEventsCascadeCycle(resource: string, id: string, relation: string): DatafnCommitEventsError {
  return new DatafnCommitEventsError(
    "DATAFN_COMMIT_EVENTS_INVALID",
    `Cannot delete: the cascade reaches a ${resource} row again through relation "${relation}", which the database ` +
      `also cascades (integrity "database"), so the database would delete rows without their commit events. ` +
      `Break the reference cycle first`,
    { diagnostics: { resource, id, relation } },
  );
}

export function commitEventsCascadeUnidentified(resource: string, relation: string): DatafnCommitEventsError {
  return new DatafnCommitEventsError(
    "DATAFN_COMMIT_EVENTS_INVALID",
    `Cannot delete: the cascade reaches a ${resource} row without an id through relation "${relation}", which the ` +
      `database also cascades (integrity "database"), so the database would delete it without its commit event. ` +
      `Give the row an id or remove it first`,
  );
}

/**
 * The message a write that can remove a watched row (a delete, or an
 * unrelate of a watched join table) gets when the adapter cannot commit its
 * events with it.
 */
export const COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE =
  "Deletes, and unrelates of a watched join table, need database transactions while commit events are enabled, " +
  "and this adapter does not support them";

function invalid(message: string): never {
  throw new DatafnCommitEventsError("DATAFN_COMMIT_EVENTS_INVALID", message);
}

/**
 * Throws unless the database stored every column in `written` exactly as
 * written (a too-small column can truncate a value, a trigger can change
 * one). Every write DataFn later relies on reads its row back in the same
 * transaction and checks it here, so a mismatch rolls that write back.
 */
function assertStoredRow(row: Record<string, unknown> | null, written: Record<string, string>): void {
  for (const [column, value] of Object.entries(written)) {
    if (row?.[column] !== value) {
      throw new DatafnCommitEventsError(
        "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH",
        `The database did not store the commit event's ${column} as written; check that the column holds long text`,
      );
    }
  }
}

/**
 * Installs commit events on a DataFn server. Pass the result in the
 * server's `plugins`.
 */
export function datafnCommitEventsPlugin(config: DatafnCommitEventsConfig): DatafnCommitEventsPlugin {
  if (!config || typeof config.onDelete !== "function") invalid("commit events need an onDelete function");
  if (!Array.isArray(config.resources) || config.resources.length === 0) {
    invalid("commit events need at least one resource");
  }
  for (const resource of config.resources) {
    if (typeof resource !== "string" || resource.length === 0) invalid("commit event resources must be non-empty strings");
  }
  const frozen: DatafnCommitEventsConfig = {
    resources: Object.freeze([...config.resources]),
    onDelete: config.onDelete,
  };
  return {
    name: "datafn-commit-events",
    runsOn: ["server"],
    [DATAFN_COMMIT_EVENTS_CAPABILITY]: frozen,
  };
}

export function getDatafnCommitEventsConfig(
  plugins: readonly DatafnPlugin[] | undefined,
): DatafnCommitEventsConfig | null {
  let found: DatafnCommitEventsConfig | null = null;
  for (const plugin of plugins ?? []) {
    const config = (plugin as Partial<DatafnCommitEventsPlugin>)[DATAFN_COMMIT_EVENTS_CAPABILITY];
    if (!config) continue;
    // A second plugin's resources would otherwise delete without events.
    if (found) invalid("only one commit events plugin can be installed; list every resource in one plugin");
    found = config;
  }
  return found;
}

type DeletePolicySide = "from" | "to";

function deletePolicyOf(relation: DatafnRelationSchema, side: DeletePolicySide): string | undefined {
  const policy = relation.onDelete;
  if (typeof policy === "string") return policy;
  if (policy && typeof policy === "object") return (policy as Record<string, string | undefined>)[side];
  return undefined;
}

/**
 * Throws DATAFN_COMMIT_EVENTS_INVALID when a watched resource can be removed
 * by a database cascade: it is the referencing side of a relation whose
 * effective integrity is "database" (the relation's own, else the schema's
 * `relationIntegrity`, as the generators decide whether to emit the foreign
 * key) and that deletes it when the referenced row is deleted. DataFn reads
 * the referencing rows before it deletes the referenced one, without locking
 * them, so a row another write attaches in between (or one DataFn skips)
 * would be removed by the database's ON DELETE CASCADE without its commit
 * event. Such relations must use integrity "application" while their
 * referencing resource is watched. Checked once, when the server starts.
 */
export function assertCommitEventsSchema(
  schema: Pick<DatafnSchema, "relations" | "relationIntegrity">,
  config: Pick<DatafnCommitEventsConfig, "resources">,
): void {
  const watched = new Set(config.resources);
  for (const relation of schema.relations ?? []) {
    if ((relation.integrity ?? schema.relationIntegrity ?? "application") !== "database") continue;
    const name = relation.relation ?? relation.inverse ?? relation.type;
    const refuse = (resource: string): never =>
      invalid(
        `Commit events cannot watch ${resource}: relation "${name}" deletes it through a database cascade ` +
          `(integrity "database" with onDelete cascade), which can remove a ${resource} row without its commit event. ` +
          `Give the relation integrity "application". On an existing database, also apply the migration that drops ` +
          `its installed ON DELETE CASCADE before enabling commit events, and check that no cascading foreign key ` +
          `remains on the watched tables (see /docs/documentation/server/commit-events#enqueue-events-with-the-delete)`,
      );
    if (relation.type === "many-many") {
      // Each join row references both sides; the generators cascade it on
      // every policy but restrict.
      const cascades = (["from", "to"] as const).some((side) => {
        const policy = deletePolicyOf(relation, side);
        return policy === "cascade" || policy === "detach" || policy === "setNull";
      });
      if (!cascades) continue;
      for (const table of manyManyJoinTables(relation)) if (watched.has(table)) refuse(table);
      continue;
    }
    // many-one rows reference `to`; one-many and htree rows reference `from`.
    const referencedSide: DeletePolicySide = relation.type === "many-one" ? "to" : "from";
    if (deletePolicyOf(relation, referencedSide) !== "cascade") continue;
    const referencing = relation.type === "many-one" ? relation.from : relation.to;
    for (const resource of endpointList(referencing)) if (watched.has(resource)) refuse(resource);
  }
}

/** Every table a many-many relation's join rows can be stored in. */
function manyManyJoinTables(relation: DatafnRelationSchema): string[] {
  return relation.joinTable
    ? [relation.joinTable]
    : endpointList(relation.from).map((from) => getRelationJoinTableName(relation, from));
}

/**
 * Whether `mutation` can remove a row of a watched resource, so its events
 * must commit with it: a delete (its cascade can reach any resource) and an
 * unrelate that names a target of a many-many relation whose join table is
 * watched (it deletes join rows). Other operations only insert or update rows of schema
 * resources and join tables. Decided from the request alone, before any
 * statement runs.
 */
export function commitEventsWriteMayDelete(
  schema: DatafnSchema,
  config: Pick<DatafnCommitEventsConfig, "resources">,
  mutation: { operation: string; resource: string; relations?: Record<string, unknown> },
): boolean {
  if (mutation.operation === "delete") return true;
  if (mutation.operation !== "unrelate" || !mutation.relations) return false;
  const watched = new Set(config.resources);
  for (const relationName of Object.keys(mutation.relations)) {
    const relation = findRelationMatch(schema, mutation.resource, relationName)?.relation;
    if (relation?.type !== "many-many") continue;
    if (!manyManyJoinTables(relation).some((table) => watched.has(table))) continue;
    if (unrelateTargetCount(mutation.relations[relationName]) !== 0) return true;
  }
  return false;
}

/**
 * The number of targets an unrelate payload names: 0 deletes no join row. A
 * payload executeUnrelate would reject counts as one, so it is refused too.
 */
function unrelateTargetCount(payload: unknown): number {
  try {
    return normalizeRelationPayload(payload).length;
  } catch {
    return 1;
  }
}

/** Whether `db` can run the callback-style transactions commit events need. */
export function supportsCommitEventTransactions(db: Adapter): boolean {
  return db.capabilities?.transactions?.supported !== false && typeof db.transaction === "function";
}

/** The message for an adapter whose internal rows commit events cannot read. */
export const COMMIT_EVENTS_UNSUPPORTED_ADAPTER_MESSAGE =
  "Commit events do not support Drizzle on MySQL: its internal reads return the driver's [rows, fields] result, " +
  "so events could be written but never claimed. Use the Kysely adapter on MySQL";

/**
 * Throws DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER for an adapter commit events
 * cannot work on although it has transactions: Drizzle on MySQL (the only
 * Drizzle dialect with transactions and without RETURNING).
 */
export function assertCommitEventsAdapter(db: Adapter | undefined): void {
  if (!db) return;
  const drizzleMysql = db.id === "drizzle" &&
    db.capabilities?.transactions?.supported === true &&
    db.capabilities?.operations?.returning === false;
  if (drizzleMysql) {
    throw new DatafnCommitEventsError("DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER", COMMIT_EVENTS_UNSUPPORTED_ADAPTER_MESSAGE);
  }
}

const OUTBOX_COLUMNS_READY = new WeakMap<object, Promise<void>>();
const FENCE_ROWS_READY = new WeakMap<object, Set<string>>();

/**
 * Creates the commit-event tables (outside any transaction) and, when a
 * namespace is given, its fence row. Safe to call repeatedly. A failure
 * throws DATAFN_COMMIT_EVENTS_UNAVAILABLE, and a namespace that is not
 * well-formed, or a commit-event table on MySQL that is not InnoDB,
 * DATAFN_COMMIT_EVENTS_INVALID.
 */
export async function ensureCommitEventTables(db: Adapter, namespace?: string): Promise<void> {
  // An invalid namespace is not a passing failure: it throws as it is.
  if (namespace !== undefined) commitEventNamespaceKey(namespace);
  try {
    await ensureTablesAndFenceRow(db, namespace);
  } catch (error) {
    // Neither is a commit-event table on a nontransactional MySQL engine.
    if (error instanceof DatafnCommitEventsError && error.code === "DATAFN_COMMIT_EVENTS_INVALID") throw error;
    throw commitEventsUnavailable(error);
  }
}

/**
 * On MySQL, throws DATAFN_COMMIT_EVENTS_INVALID unless both commit-event
 * tables use InnoDB. On a nontransactional engine (MyISAM, say) an event or
 * decision does not roll back with its write, and updating the fence row
 * locks nothing, so a drain could authorize cleanup against a stale read.
 * Other dialects are always transactional; an adapter without `rawSql`
 * (Prisma) cannot be checked, which the guide leaves to the host.
 */
async function assertTransactionalEngine(db: Adapter): Promise<void> {
  const rawSql = db.rawSql;
  if (rawSql?.dialect !== "mysql") return;
  const tables = [COMMIT_EVENT_OUTBOX_TABLE, COMMIT_EVENT_FENCE_TABLE];
  const rows = await rawSql.query(
    "SELECT TABLE_NAME AS table_name, ENGINE AS engine FROM information_schema.TABLES " +
      "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?, ?)",
    tables,
  );
  for (const table of tables) {
    const row = rows.find((candidate) => String(candidate.table_name) === table);
    // Just created, so a missing row is a passing catalog failure.
    if (!row) throw new Error(`Could not read the storage engine of ${table}`);
    const engine = String(row.engine ?? "");
    if (engine.toLowerCase() !== "innodb") {
      invalid(
        `Commit events need a transactional table engine on MySQL: ${table} uses ${engine || "an unknown engine"}, ` +
          "so its rows would not roll back with the write and its fence would not lock. Convert it with " +
          `ALTER TABLE ${table} ENGINE = InnoDB`,
      );
    }
  }
}

async function ensureTablesAndFenceRow(db: Adapter, namespace?: string): Promise<void> {
  const key = adapterIdentity(db);
  let ready = OUTBOX_COLUMNS_READY.get(key);
  if (!ready) {
    ready = (async () => {
      for (const table of [COMMIT_EVENT_OUTBOX_TABLE, COMMIT_EVENT_FENCE_TABLE]) {
        try {
          await ensureInternalTable(db, table);
        } catch {
          // Two processes creating the table at once: PostgreSQL can fail one
          // CREATE TABLE IF NOT EXISTS on its catalog after the other one
          // committed. Checking again finds the table.
          await ensureInternalTable(db, table);
        }
      }
      await assertTransactionalEngine(db);
    })();
    OUTBOX_COLUMNS_READY.set(key, ready);
    ready.catch(() => {
      if (OUTBOX_COLUMNS_READY.get(key) === ready) OUTBOX_COLUMNS_READY.delete(key);
    });
  }
  await ready;
  if (namespace === undefined) return;
  const fenceId = commitEventNamespaceKey(namespace);
  let fenceIds = FENCE_ROWS_READY.get(key);
  if (fenceIds?.has(fenceId)) return;
  const where = [{ field: "id", op: "eq" as const, value: fenceId }];
  if (!(await db.internal.findOne(COMMIT_EVENT_FENCE_TABLE, where))) {
    try {
      await db.internal.create(COMMIT_EVENT_FENCE_TABLE, {
        id: fenceId,
        namespace,
        token: randomUUID(),
        updated_at: new Date().toISOString(),
      });
    } catch (error) {
      // A concurrent writer created it first.
      if (!(await db.internal.findOne(COMMIT_EVENT_FENCE_TABLE, where))) throw error;
    }
  }
  if (!fenceIds) {
    fenceIds = new Set();
    FENCE_ROWS_READY.set(key, fenceIds);
  }
  fenceIds.add(fenceId);
}

/**
 * Takes the namespace's commit-event fence in the transaction `tx`: an update
 * of its fence row, which the database holds locked until `tx` ends. DataFn
 * writes take it as their transaction's first statement while commit events
 * are installed, and `drainCommitEvents` takes it before calling `resolve`, so
 * the two never interleave. An application that writes references outside
 * DataFn takes it in those transactions too. A failure (for example a
 * serialization failure after waiting for the fence under PostgreSQL
 * REPEATABLE READ) throws DATAFN_COMMIT_EVENTS_UNAVAILABLE; retry the
 * transaction.
 */
export async function takeCommitEventFence(tx: Adapter, namespace: string): Promise<void> {
  commitEventNamespaceKey(namespace);
  try {
    await holdOrCreateFence(tx, namespace);
  } catch (error) {
    throw commitEventsUnavailable(error);
  }
}

async function holdOrCreateFence(tx: Adapter, namespace: string): Promise<void> {
  const now = new Date().toISOString();
  const fenceId = commitEventNamespaceKey(namespace);
  if (await updateCommitEventFence(tx, fenceId, now)) return;
  // Inserting the row holds it as well; a concurrent insert fails the write.
  // Some adapters read the inserted row back (Kysely and Prisma on MySQL),
  // which is fine for one fence but not between several: the drainer, which
  // takes several, never inserts here (see holdFences in drainCommitEvents).
  await tx.internal.create(COMMIT_EVENT_FENCE_TABLE, {
    id: fenceId,
    namespace,
    token: randomUUID(),
    updated_at: now,
  });
}

/** Updates the fence row `fenceId` (a namespace key) with a fresh token; false when there is none. */
async function updateCommitEventFence(tx: Adapter, fenceId: string, now: string): Promise<boolean> {
  // A fresh token, so drivers that count only changed rows (MySQL) report it.
  const updated = await tx.internal.update(
    COMMIT_EVENT_FENCE_TABLE,
    [{ field: "id", op: "eq", value: fenceId }],
    { token: randomUUID(), updated_at: now },
  );
  return updated > 0;
}

/** Forgets that the fence row `fenceId` exists, so the next ensure checks again. */
function forgetFenceRow(db: Adapter, fenceId: string): void {
  FENCE_ROWS_READY.get(adapterIdentity(db))?.delete(fenceId);
}

const COMMIT_EVENT_PAYLOAD_NOT_JSON = "a commit event payload must be JSON";

function validateEventInput(event: CommitEventInput): { type: string; payload: string } {
  if (!event || typeof event.type !== "string" || event.type.length === 0) {
    invalid("a commit event needs a non-empty type");
  }
  if (event.type.length > MAX_EVENT_TYPE_LENGTH) invalid(`a commit event type is at most ${MAX_EVENT_TYPE_LENGTH} characters`);
  let payload: string | undefined;
  try {
    payload = JSON.stringify(event.payload ?? null);
  } catch (error) {
    // What the payload's toJSON or getter threw can name rows the caller may
    // not see, and this refusal reaches the client: its text goes only to
    // the cause and the operator-only diagnostics.
    throw new DatafnCommitEventsError("DATAFN_COMMIT_EVENTS_INVALID", COMMIT_EVENT_PAYLOAD_NOT_JSON, {
      cause: error,
      diagnostics: { serializerError: String(error) },
    });
  }
  if (payload === undefined) invalid(COMMIT_EVENT_PAYLOAD_NOT_JSON);
  return { type: event.type, payload };
}

async function insertCommitEvent(
  tx: Adapter,
  namespace: string,
  resource: string,
  recordId: string,
  { type, payload }: { type: string; payload: string },
): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  // What a callback sees of the event, and what claims and drains select
  // by; each must be stored exactly.
  const identity = {
    id,
    namespace,
    namespace_key: commitEventNamespaceKey(namespace),
    type,
    resource,
    record_id: recordId,
    payload,
    state: "queued",
  };
  let stored: Record<string, unknown> | null;
  try {
    await tx.internal.create(COMMIT_EVENT_OUTBOX_TABLE, {
      ...identity,
      decision: "",
      generation: 0,
      fence_token: "",
      attempts: 0,
      next_attempt_at: now,
      last_error: "",
      created_at: now,
      updated_at: now,
    });
    // Read back in the write's transaction: a column the database cut short
    // (or changed) fails the write instead of reaching the resolver changed.
    stored = await tx.internal.findOne(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: id }]);
  } catch (error) {
    // A statement that failed (a deadlock, lock-wait timeout or lost
    // connection) rolls the write back: retryable, and not stored.
    throw commitEventsUnavailable(error);
  }
  assertStoredRow(stored, identity);
  return id;
}

type ModelWhere = Array<{ field: string; operator: string; value: unknown }>;
interface DeleteParams {
  model: string;
  where: ModelWhere;
  namespace?: string;
}

/**
 * `db` for one DataFn write, reporting each deleted record of a watched
 * resource to the plugin's `onDelete` with an enqueue bound to `db`. Inside a
 * transaction (`inTransaction`) the events commit or roll back with the
 * write. Without one a watched delete is refused: callers reject such
 * deletes up front, so this is only a backstop.
 *
 * A watched delete reads the rows it matches, then deletes each by id and
 * reports only the rows its own statement removed (a row a concurrent
 * transaction deleted first is reported by that transaction).
 */
/**
 * `promise` with a no-op rejection handler attached, so the runtime never
 * reports its rejection as unhandled. The promise itself still rejects for
 * anyone who awaits it.
 */
function observed<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

export function withCommitEvents(
  db: Adapter,
  config: DatafnCommitEventsConfig | null,
  namespace: string,
  inTransaction: boolean,
): Adapter {
  if (!config) return db;
  const watched = new Set(config.resources);

  const report = async (resource: string, row: Record<string, unknown>) => {
    let open = true;
    const id = String(row.id);
    const enqueues: Array<Promise<string>> = [];
    // One report's enqueues run one at a time on the write's connection:
    // each insert and its read-back start only after the previous enqueue
    // settled, and none touches the database once one has failed. A MySQL
    // deadlock or lock-wait timeout rolls the whole transaction back, so a
    // statement already queued behind the failed insert would otherwise run
    // in autocommit and commit an event the outer ROLLBACK cannot undo.
    let chain: Promise<unknown> = Promise.resolve();
    let enqueueFailure: { error: unknown } | null = null;
    let hookFailure: { error: unknown } | null = null;
    try {
      const returned = config.onDelete({
        namespace,
        resource,
        id,
        record: { ...row },
        enqueueCommitEvent: (event) => {
          if (!open) {
            return observed(Promise.reject(new DatafnCommitEventsError(
              "DATAFN_COMMIT_EVENTS_INVALID",
              "enqueueCommitEvent was called after its onDelete hook returned",
            )));
          }
          // Observed at once, so a rejection the hook does not wait for is
          // never an unhandled rejection; it still fails the write below.
          const enqueued = observed(
            (async () => {
              // The event as it was when the hook enqueued it.
              const input = validateEventInput(event);
              await chain;
              if (enqueueFailure) throw enqueueFailure.error;
              return insertCommitEvent(db, namespace, resource, id, input);
            })().catch((error: unknown) => {
              enqueueFailure ??= { error };
              throw error;
            }),
          );
          chain = enqueued.catch(() => {});
          enqueues.push(enqueued);
          return enqueued;
        },
      });
      // A synchronous hook has returned: close before the await below lets
      // a microtask it queued enqueue.
      if (typeof (returned as PromiseLike<void> | undefined)?.then !== "function") open = false;
      await returned;
    } catch (error) {
      hookFailure = { error };
    } finally {
      open = false;
    }
    // A deleting write whose event was not stored never commits: an enqueue
    // that failed fails the write even when the hook caught the rejection
    // (or did not wait for it). Every enqueue settles first, so none is
    // still running in the transaction when it ends.
    const settled = await Promise.allSettled(enqueues);
    // An enqueue whose statement failed is reported as such even when the
    // hook then failed too (it rethrew or wrapped the rejection, or its own
    // query hit the aborted transaction): the write stays retryable.
    const failure = enqueueFailure as { error: unknown } | null;
    if (failure && isCommitEventsUnavailable(failure.error)) throw failure.error;
    if (hookFailure) throw hookFailure.error;
    const failed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failed) throw failed.reason;
  };

  const deleteWatched = async (p: DeleteParams): Promise<number> => {
    if (!p.where || p.where.length === 0) {
      throw new Error("delete requires a non-empty where clause; use deleteMany to delete all rows");
    }
    if (!inTransaction) {
      throw new DatafnCommitEventsError(
        "DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS",
        COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
      );
    }
    const rows = await db.findMany({ model: p.model, where: p.where, namespace: p.namespace } as any);
    let removed = 0;
    for (const row of rows as Array<Record<string, unknown>>) {
      if (row.id === undefined || row.id === null) continue;
      const count = await db.deleteMany({
        model: p.model,
        where: [...p.where, { field: "id", operator: "eq", value: row.id }],
        namespace: p.namespace,
      } as any);
      if (count <= 0) continue;
      removed += count;
      await report(p.model, row);
    }
    return removed;
  };

  const target = db as Adapter & Record<string, unknown>;
  const overrides: Record<string, (...args: any[]) => Promise<unknown>> = {
    async delete(p: DeleteParams) {
      if (!watched.has(p.model)) return db.delete(p as any);
      // A missing row is a no-op, as on every adapter; a row is only ever
      // removed through deleteWatched, so each removal is reported.
      await deleteWatched(p);
    },
    async deleteMany(p: DeleteParams) {
      if (!watched.has(p.model)) return db.deleteMany(p as any);
      return deleteWatched(p);
    },
    async transaction(fn: (tx: Adapter) => Promise<unknown>, ...rest: unknown[]) {
      return (db.transaction as (...a: unknown[]) => Promise<unknown>).call(
        db,
        (tx: Adapter) => fn(withCommitEvents(tx, config, namespace, true)),
        ...rest,
      );
    },
  };
  const wrapped = new Proxy(target, {
    get(obj, key) {
      if (key === COMMIT_EVENTS_WRAPPED) return true;
      const value = Reflect.get(obj, key, obj);
      if (typeof value !== "function") return value;
      if (typeof key === "string" && Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
      return value.bind(obj);
    },
  });
  registerAdapterWrapper(wrapped, db);
  return wrapped;
}

// ---------------------------------------------------------------------------
// Draining
// ---------------------------------------------------------------------------

export interface DatafnCommitEvent {
  /** Stable id assigned when the event was enqueued with its write. */
  id: string;
  namespace: string;
  type: string;
  resource: string;
  recordId: string;
  payload: CommitEventJson;
  createdAt: string;
  /** Claims so far, this one included. */
  attempts: number;
  /** The current claim's fencing token; it rises with every claim. */
  generation: number;
}

export interface DatafnAuthorizedCommitEvent extends DatafnCommitEvent {
  /** The payload `resolve` returned with its "cleanup" decision. */
  decision: CommitEventJson;
}

export type DatafnCommitEventDecision =
  /** Authorized: record it durably and deliver. Final for this event. */
  | { action: "cleanup"; payload?: CommitEventJson }
  /** Nothing to do (for example, the object is referenced again): drop the event. */
  | { action: "skip" }
  /** Ask again later, after `delayMs` (default: the retry backoff). */
  | { action: "defer"; delayMs?: number };

export interface DrainCommitEventsOptions {
  /**
   * Rechecks authoritative ownership and references and decides the event.
   * Runs inside a database transaction on `ctx.db` that has already fenced
   * this event's claim and taken the namespace's commit-event fence; the
   * decision is written in the same transaction. Every DataFn write in the
   * namespace takes that fence first in its own transaction, so a write
   * committed before the fence was taken is visible to reads through
   * `ctx.db`, and one not yet committed waits until the decision commits (it
   * is ordered after it). Read through `ctx.db` only; a throw retries the
   * event with backoff.
   */
  resolve(event: DatafnCommitEvent, ctx: { db: Adapter }): Promise<DatafnCommitEventDecision>;
  /**
   * Performs the authorized external cleanup. Called outside any transaction
   * and again with the same `idempotencyKey` after a failure, a lost
   * acknowledgment or an expired lease, so it must be idempotent. A throw
   * retries the delivery with backoff; the decision is not re-resolved.
   */
  deliver(
    event: DatafnAuthorizedCommitEvent,
    ctx: { idempotencyKey: string; generation: number; attempt: number },
  ): Promise<void>;
  /**
   * Other namespaces whose references `resolve` reads for `event`. Their
   * fence rows are created before the resolve transaction if missing, and
   * their fences are taken with the event's own, before any read in it (all
   * in sorted order); a fence taken inside `resolve` would come after the
   * snapshot under MySQL REPEATABLE READ.
   */
  fenceNamespaces?(event: DatafnCommitEvent): readonly string[];
  /** Only events of this namespace (default: every namespace). */
  namespace?: string;
  /** Most events claimed in one call, a positive integer (default 50). */
  limit?: number;
  /** How long a claim keeps other drainers away (default 5 minutes). */
  leaseMs?: number;
  /** Exponential retry backoff: first delay and cap (defaults 1 second and 5 minutes). */
  retry?: { baseMs?: number; maxMs?: number };
  /** Clock in epoch milliseconds (default Date.now). */
  now?: () => number;
  logger?: DatafnLogger;
}

export interface DrainCommitEventsResult {
  /** Events this call claimed. */
  claimed: number;
  /** Delivered and acknowledged. */
  delivered: number;
  /** Resolved as "skip" and dropped. */
  skipped: number;
  /** Resolved as "defer". */
  deferred: number;
  /** Failed to resolve or deliver; the retry was scheduled. */
  retried: number;
  /**
   * Claim lost to another drainer (its lease expired), so not settled here,
   * or delivered but not acknowledged; another drain settles it.
   */
  lost: number;
  /** Failed, and the retry could not be recorded; retried when the lease expires. */
  stalled: number;
}

interface ClaimedEvent {
  event: Omit<DatafnCommitEvent, "payload">;
  /** The row's namespace_key as stored; it must be the key of `event.namespace`. */
  namespaceKey: string;
  state: string;
  /** The payload as stored (JSON text); every callback gets its own parse. */
  payload: string;
  /** The recorded cleanup decision as stored (JSON text); every delivery gets its own parse. */
  decision: string;
}

class LostClaimError extends Error {}

/** A fence row went missing after the drainer ensured it; recreated on the next attempt. */
class MissingFenceError extends Error {}

/**
 * Stored JSON text, parsed. Text that is not JSON (a column that cut it
 * short) throws, so the event is retried with the error recorded rather
 * than handed on changed.
 */
function parseStored(text: string, column: string): CommitEventJson {
  try {
    return JSON.parse(text) as CommitEventJson;
  } catch {
    throw new DatafnCommitEventsError(
      "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH",
      `The commit event's stored ${column} is not JSON; check that the column holds long text`,
    );
  }
}

/** A fresh copy of the claimed event for one callback, from the stored payload. */
function eventFor(claimed: ClaimedEvent): DatafnCommitEvent {
  return { ...claimed.event, payload: parseStored(claimed.payload, "payload") };
}

/**
 * Throws unless `row`, read back after a claim or authorization update, is
 * still the event `claimed` holds: the same identity, payload, generation and
 * attempts, and the state and decision the drainer acts on. A trigger or a
 * column that rewrote any of them would otherwise let one idempotency key
 * deliver different events or decisions; on a mismatch nothing is delivered
 * (an authorization rolls back), and the event is retried with the error
 * recorded.
 */
function assertClaimedRow(row: Record<string, unknown> | null, claimed: ClaimedEvent): void {
  const { event } = claimed;
  const expected: Record<string, string> = {
    namespace: event.namespace,
    namespace_key: claimed.namespaceKey,
    type: event.type,
    resource: event.resource,
    record_id: event.recordId,
    created_at: event.createdAt,
    payload: claimed.payload,
    state: claimed.state,
    decision: claimed.decision,
    generation: String(event.generation),
    attempts: String(event.attempts),
  };
  for (const [column, value] of Object.entries(expected)) {
    if (!row || String(row[column] ?? "") !== value) {
      throw new DatafnCommitEventsError(
        "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH",
        `The commit event's stored ${column} changed while it was claimed; it is not delivered`,
      );
    }
  }
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) invalid(`${name} must be a positive integer`);
  return value;
}

/** A positive delay of at most MAX_COMMIT_EVENT_DELAY_MS, so every scheduled time is a valid Date. */
function positiveDelay(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_COMMIT_EVENT_DELAY_MS) {
    invalid(`${name} must be a positive number of milliseconds, at most ${MAX_COMMIT_EVENT_DELAY_MS}`);
  }
  return value;
}

type NormalizedDecision =
  | { action: "cleanup"; payload: string }
  | { action: "skip" }
  | { action: "defer"; delayMs?: number };

function normalizeDecision(decision: DatafnCommitEventDecision): NormalizedDecision {
  const action = (decision as { action?: unknown } | null | undefined)?.action;
  if (action === "skip") return { action };
  if (action === "cleanup") {
    // Stored and delivered as JSON text, so the first delivery and every
    // replay see the same value (JSON drops undefined fields and turns
    // non-finite numbers into null).
    const payload = JSON.stringify((decision as { payload?: CommitEventJson }).payload ?? null) as string | undefined;
    if (payload === undefined) invalid("a cleanup decision's payload must be JSON");
    return { action, payload };
  }
  if (action === "defer") {
    const delayMs = (decision as { delayMs?: number }).delayMs;
    if (delayMs !== undefined && (typeof delayMs !== "number" || Number.isNaN(delayMs) || delayMs < 0)) {
      invalid("a defer decision's delayMs must be a non-negative number");
    }
    // A longer defer (Infinity included) waits the longest delay DataFn schedules.
    return { action, delayMs: delayMs === undefined ? undefined : Math.min(delayMs, MAX_COMMIT_EVENT_DELAY_MS) };
  }
  return invalid(`resolve returned an unknown decision: ${JSON.stringify(decision)}`);
}

/**
 * Claims due commit events and settles each: unresolved events are resolved
 * in a fenced transaction, authorized events are delivered and then
 * acknowledged by deleting them. Every state change is conditional on the
 * claim's generation, so a drainer whose lease expired cannot overwrite or
 * acknowledge an event another drainer has claimed since.
 *
 * Requires an adapter with transactions; it throws
 * DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS otherwise, before claiming.
 */
export async function drainCommitEvents(
  db: Adapter,
  options: DrainCommitEventsOptions,
): Promise<DrainCommitEventsResult> {
  if (typeof options?.resolve !== "function" || typeof options.deliver !== "function") {
    invalid("drainCommitEvents needs resolve and deliver functions");
  }
  if (!supportsCommitEventTransactions(db)) {
    throw new DatafnCommitEventsError(
      "DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS",
      "Draining commit events needs database transactions, and this adapter does not support them",
    );
  }
  assertCommitEventsAdapter(db);
  if (options.namespace !== undefined && typeof options.namespace !== "string") invalid("namespace must be a string");
  const scopeKey = options.namespace === undefined ? undefined : commitEventNamespaceKey(options.namespace);
  if (options.fenceNamespaces !== undefined && typeof options.fenceNamespaces !== "function") {
    invalid("fenceNamespaces must be a function");
  }
  const limit = positiveInteger(options.limit, DEFAULT_DRAIN_LIMIT, "limit");
  const leaseMs = positiveDelay(options.leaseMs, DEFAULT_LEASE_MS, "leaseMs");
  const baseMs = positiveDelay(options.retry?.baseMs, DEFAULT_RETRY_BASE_MS, "retry.baseMs");
  const maxMs = positiveDelay(options.retry?.maxMs, DEFAULT_RETRY_MAX_MS, "retry.maxMs");
  const clock = options.now ?? Date.now;
  const at = (offsetMs = 0) => new Date(clock() + offsetMs).toISOString();
  const backoff = (attempts: number) => Math.min(baseMs * 2 ** Math.min(Math.max(attempts - 1, 0), 30), maxMs);
  const result: DrainCommitEventsResult = {
    claimed: 0, delivered: 0, skipped: 0, deferred: 0, retried: 0, lost: 0, stalled: 0,
  };

  await ensureCommitEventTables(db);

  const owned = (id: string, generation: number) => [
    { field: "id", op: "eq" as const, value: id },
    { field: "generation", op: "eq" as const, value: generation },
  ];
  // Every conditional update writes a fresh token, so drivers that count
  // only changed rows (MySQL) report the row even under a fixed clock.
  const touched = () => ({ fence_token: randomUUID(), updated_at: at() });

  const scheduleRetry = async (claimed: ClaimedEvent, error: unknown): Promise<"retried" | "lost" | "stalled"> => {
    const { event } = claimed;
    try {
      const updated = await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, owned(event.id, event.generation), {
        last_error: String(error).slice(0, MAX_ERROR_LENGTH),
        next_attempt_at: at(backoff(event.attempts)),
        ...touched(),
      });
      // A later claim superseded this one; that drainer settles the event.
      return updated > 0 ? "retried" : "lost";
    } catch (updateError) {
      // The lease still expires, so another drain retries the event.
      options.logger?.error("Commit event retry could not be scheduled", {
        error: String(updateError),
        operation: "commit-events.drain",
        eventId: event.id,
      });
      return "stalled";
    }
  };

  for (const row of await dueEvents()) {
    let taken: { claimed: ClaimedEvent; stored: Record<string, unknown> } | null;
    try {
      taken = await claim(row);
    } catch (error) {
      // A contested claim can fail (a serialization failure or lock timeout
      // when another drainer updates the row first). Nothing was taken, so
      // the event is left for its next drain.
      options.logger?.error("Commit event could not be claimed", {
        error: String(error),
        operation: "commit-events.drain",
        eventId: String(row.id),
      });
      continue;
    }
    if (!taken) continue;
    const { claimed } = taken;
    result.claimed += 1;
    try {
      assertClaimedRow(taken.stored, claimed);
      assertNamespaceKey(claimed);
      if (claimed.state !== "authorized") {
        const outcome = await resolveClaimed(claimed);
        if (outcome === "skipped" || outcome === "deferred") {
          result[outcome] += 1;
          continue;
        }
      }
      await deliverClaimed(claimed);
    } catch (error) {
      if (error instanceof LostClaimError) {
        result.lost += 1;
        continue;
      }
      options.logger?.error("Commit event deferred for retry", {
        error: String(error),
        operation: "commit-events.drain",
        eventId: claimed.event.id,
        type: claimed.event.type,
      });
      result[await scheduleRetry(claimed, error)] += 1;
    }
  }
  return result;

  /**
   * Due events, oldest first, at most `limit`: one query. A scoped drain
   * compares `namespace_key`, an exact key no collation folds, so the
   * database returns only the namespace's own events and a backlog of other
   * namespaces cannot starve it.
   */
  async function dueEvents(): Promise<Array<Record<string, unknown>>> {
    return db.internal.findMany(
      COMMIT_EVENT_OUTBOX_TABLE,
      [
        { field: "next_attempt_at", op: "lte", value: at() },
        ...(scopeKey !== undefined ? [{ field: "namespace_key", op: "eq" as const, value: scopeKey }] : []),
      ],
      { orderBy: "next_attempt_at", limit },
    );
  }

  /**
   * Throws unless the claimed row's namespace is exactly the one its key
   * names (and, scoped, the one asked for). A row that fails (written by
   * hand, or a namespace column that cut the text short) is never resolved
   * or delivered: it is retried with backoff and the error recorded, so it
   * leaves the due scan instead of holding a slot in it.
   */
  function assertNamespaceKey(claimed: ClaimedEvent): void {
    const { namespace } = claimed.event;
    let matches = false;
    try {
      matches = commitEventNamespaceKey(namespace) === claimed.namespaceKey &&
        (options.namespace === undefined || namespace === options.namespace);
    } catch {
      // A stored namespace that is not well-formed has no exact key.
    }
    if (!matches) {
      throw new DatafnCommitEventsError(
        "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH",
        "The commit event's namespace does not match its namespace_key; it is not resolved or delivered",
      );
    }
  }

  async function claim(
    row: Record<string, unknown>,
  ): Promise<{ claimed: ClaimedEvent; stored: Record<string, unknown> } | null> {
    const id = String(row.id);
    const generation = Number(row.generation ?? 0);
    const attempts = Number(row.attempts ?? 0) + 1;
    const claimedCount = await db.internal.update(
      COMMIT_EVENT_OUTBOX_TABLE,
      [
        ...owned(id, generation),
        { field: "next_attempt_at", op: "eq", value: row.next_attempt_at },
        // The state this claim acts on must be the committed one.
        { field: "state", op: "eq", value: row.state },
      ],
      {
        generation: generation + 1,
        attempts,
        next_attempt_at: at(leaseMs),
        ...touched(),
      },
    );
    if (claimedCount === 0) return null;
    // The row this claim holds, read back: a later claim has superseded it
    // when it is gone, and the drain checks it against the scanned row
    // (assertClaimedRow) before resolving or delivering anything.
    const stored = await db.internal.findOne(COMMIT_EVENT_OUTBOX_TABLE, owned(id, generation + 1));
    if (!stored) return null;
    const text = (column: string) => String(row[column] ?? "");
    const claimed: ClaimedEvent = {
      namespaceKey: text("namespace_key"),
      state: text("state"),
      payload: text("payload"),
      decision: text("decision"),
      event: {
        id,
        namespace: text("namespace"),
        type: text("type"),
        resource: text("resource"),
        recordId: text("record_id"),
        createdAt: text("created_at"),
        attempts,
        generation: generation + 1,
      },
    };
    return { claimed, stored };
  }

  /**
   * The event's namespace and the extra ones, deduplicated and sorted by
   * their keys, so every drainer takes the fences in one order.
   */
  function fencesFor(claimed: ClaimedEvent): string[] {
    // A configured callback must name its namespaces: anything but an array
    // (null included) retries the event rather than resolving it unfenced.
    const extra: unknown = options.fenceNamespaces ? options.fenceNamespaces(eventFor(claimed)) : [];
    if (!Array.isArray(extra)) invalid("fenceNamespaces must return an array of namespaces");
    for (const namespace of extra) {
      if (typeof namespace !== "string" || namespace.length === 0) invalid("fenceNamespaces must return non-empty strings");
    }
    const byKey = new Map<string, string>();
    for (const namespace of [claimed.event.namespace, ...(extra as string[])]) {
      byKey.set(commitEventNamespaceKey(namespace), namespace);
    }
    return [...byKey.keys()].sort().map((fenceId) => byKey.get(fenceId)!);
  }

  /**
   * Takes every fence in `tx` by updating its row, never inserting one: an
   * insert can read the row back (Kysely and Prisma on MySQL), and that
   * plain read would fix an InnoDB REPEATABLE READ snapshot before the later
   * fences are held. The rows were ensured before the transaction began; a
   * row removed since then fails this attempt, and the retry recreates it.
   */
  async function holdFences(tx: Adapter, namespaces: readonly string[]): Promise<void> {
    const now = at();
    for (const namespace of namespaces) {
      const fenceId = commitEventNamespaceKey(namespace);
      if (await updateCommitEventFence(tx, fenceId, now)) continue;
      forgetFenceRow(db, fenceId);
      throw new MissingFenceError(`The commit-event fence row of namespace "${namespace}" is missing; it is recreated on retry`);
    }
  }

  async function resolveClaimed(claimed: ClaimedEvent): Promise<"authorized" | "skipped" | "deferred"> {
    const { event } = claimed;
    const fences = fencesFor(claimed);
    // Fence rows are created outside the decision's transaction.
    for (const namespace of fences) await ensureCommitEventTables(db, namespace);
    return db.transaction(
      async (trx): Promise<"authorized" | "skipped" | "deferred"> => {
        const tx = trx as unknown as Adapter;
        const where = owned(event.id, event.generation);
        // Fences the claim first: holds the event row until the decision
        // commits, and fails if a later claim superseded this one.
        if ((await tx.internal.update(COMMIT_EVENT_OUTBOX_TABLE, where, touched())) === 0) {
          throw new LostClaimError();
        }
        // Then the namespace fences, before any plain read: under MySQL
        // InnoDB REPEATABLE READ the first non-locking read fixes the
        // transaction's snapshot, so it must come after every write ordered
        // before this decision has committed.
        await holdFences(tx, fences);
        // A drainer whose lease expired while it resolved may have committed
        // a decision after this claim read the row: it is final, keep it.
        const current = await tx.internal.findOne(COMMIT_EVENT_OUTBOX_TABLE, where);
        if (current && String(current.state) === "authorized") {
          // Delivered from this row: it must still be the claimed event.
          const decided = { ...claimed, state: "authorized", decision: String(current.decision ?? "") };
          assertClaimedRow(current, decided);
          claimed.state = decided.state;
          claimed.decision = decided.decision;
          return "authorized";
        }
        const decision = normalizeDecision(await options.resolve(eventFor(claimed), { db: tx }));
        if (decision.action === "skip") {
          if ((await tx.internal.delete(COMMIT_EVENT_OUTBOX_TABLE, where)) === 0) throw new LostClaimError();
          return "skipped";
        }
        if (decision.action === "defer") {
          if ((await tx.internal.update(COMMIT_EVENT_OUTBOX_TABLE, where, {
            next_attempt_at: at(decision.delayMs ?? backoff(event.attempts)),
            last_error: "",
            ...touched(),
          })) === 0) throw new LostClaimError();
          return "deferred";
        }
        const authorization = { state: "authorized", decision: decision.payload };
        if ((await tx.internal.update(COMMIT_EVENT_OUTBOX_TABLE, where, {
          ...authorization,
          ...touched(),
        })) === 0) throw new LostClaimError();
        // Delivered from the decision as stored, as every replay is, and
        // replayed only while the state reads "authorized": a state or
        // decision the database stored differently rolls the decision back
        // instead, so the event stays queued and is retried.
        // The event the resolver checked must also be the one stored, so
        // every delivery under this key carries the same event.
        const authorized = await tx.internal.findOne(COMMIT_EVENT_OUTBOX_TABLE, where);
        assertStoredRow(authorized, authorization);
        const decided = { ...claimed, ...authorization };
        assertClaimedRow(authorized, decided);
        claimed.state = decided.state;
        claimed.decision = decided.decision;
        return "authorized";
      },
    );
  }

  async function deliverClaimed(claimed: ClaimedEvent): Promise<void> {
    const { event } = claimed;
    // The stored representation, freshly parsed: a replay with the same
    // idempotency key receives exactly the same event and decision.
    await options.deliver(
      { ...eventFor(claimed), decision: parseStored(claimed.decision, "decision") },
      { idempotencyKey: event.id, generation: event.generation, attempt: event.attempts },
    );
    let acknowledged = 0;
    try {
      acknowledged = await db.internal.delete(COMMIT_EVENT_OUTBOX_TABLE, owned(event.id, event.generation));
    } catch (error) {
      // Delivered but not acknowledged: the lease expires and the event is
      // delivered again with the same idempotency key.
      options.logger?.error("Commit event delivered but not acknowledged", {
        error: String(error),
        operation: "commit-events.drain",
        eventId: event.id,
      });
      throw new LostClaimError();
    }
    if (acknowledged === 0) throw new LostClaimError();
    result.delivered += 1;
  }
}

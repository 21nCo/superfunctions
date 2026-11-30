/**
 * DATA-54: durable capture of commit events.
 *
 * `datafnCommitEventsPlugin` names resources whose permanent deletes the
 * application wants to hear about. Its `onDelete` hook runs inside the
 * deleting write's database transaction and may call `enqueueCommitEvent`,
 * which inserts the event, with a stable id, in that same transaction: a
 * rolled-back write leaves no event, and a committed one always has its
 * event. Each such write first takes its namespace's commit-event fence.
 *
 * This module is capture only and is not exported from the package: nothing
 * claims, resolves or delivers the stored events yet. DATA-109 adds the
 * drainer (claims, the resolver's recheck under the fence, retries and the
 * idempotent sink) and enables the integration for hosts with it. Until
 * then a host cannot install the plugin (its capability symbol is private
 * to this module), so no host write takes the fence or stores an event
 * that nothing would deliver.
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

/**
 * Marks the commit events plugin among the server's plugins. Deliberately not
 * `Symbol.for`: only this module can mint the plugin, and the package does
 * not export it until the delivery slice (DATA-109) ships the drainer, so a
 * host cannot enable capture of events nothing would deliver.
 */
export const DATAFN_COMMIT_EVENTS_CAPABILITY: unique symbol = Symbol("datafn.commit-events");

const MAX_EVENT_TYPE_LENGTH = 200;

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
 * Refuses a delete of a watched resource that matched a row without an id
 * (one written outside DataFn, say): DataFn deletes watched rows one by one,
 * by id, and reports each with its id, so it could neither delete that row
 * alone nor give its event a record id. Thrown before the delete removes
 * anything, inside the write's transaction, so the write fails rather than
 * reporting a deletion that left the row in place or removed it without an
 * event. Not stored for idempotency: the same write applies once the row has
 * an id or is gone.
 */
export function commitEventsWatchedRowUnidentified(resource: string): DatafnCommitEventsError {
  return new DatafnCommitEventsError(
    "DATAFN_COMMIT_EVENTS_INVALID",
    `Cannot delete: the delete matches a ${resource} row without an id, so DataFn cannot remove it with its commit ` +
      `event. Give the row an id or remove it first`,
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
          `remains on the watched tables`,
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
 * locks nothing, so a later cleanup decision could rest on a stale read.
 * Other dialects are always transactional; an adapter without `rawSql`
 * (Prisma) cannot be checked, which stays the host's precondition.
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
 * are installed, so a cleanup decision that takes it (the drainer DATA-109
 * adds) never interleaves with one. A failure (for example a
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
  // which is fine for one fence but not between several: a caller that
  // takes several must not insert here.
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
  // The event's identity, which the write commits and later readers select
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
 * A watched delete reads the rows it matches, refuses the write if one has
 * no id, then deletes each by id and reports only the rows its own statement
 * removed (a row a concurrent transaction deleted first is reported by that
 * transaction).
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
    const rows = (await db.findMany({ model: p.model, where: p.where, namespace: p.namespace } as any)) as Array<
      Record<string, unknown>
    >;
    // Fail closed, before deleting anything: a matched row without an id can
    // be neither deleted alone nor reported (see the cascade's same check).
    if (rows.some((row) => String(row.id ?? "") === "")) throw commitEventsWatchedRowUnidentified(p.model);
    let removed = 0;
    for (const row of rows) {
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

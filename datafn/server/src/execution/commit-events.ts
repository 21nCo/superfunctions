/**
 * Durable commit events: transactional delete capture. A host installs
 * `datafnCommitEventsPlugin` to learn about permanent deletes of chosen
 * resources; its `onDelete` hook runs inside the deleting write's transaction
 * and enqueues sealed events with it. `drainCommitEvents`
 * (commit-event-delivery.ts) claims, resolves and delivers them.
 */
import { createHash, randomUUID } from "crypto";
import { endpointList, getRelationJoinTableName } from "@datafn/core";
import type { Adapter } from "@superfunctions/db";

import type { DatafnPlugin, DatafnRelationSchema, DatafnSchema } from "../core-types.js";
import type { DatafnLogger } from "../logger.js";
import { runNamespaceWriteTransaction, type NamespaceWriteFence } from "../namespace-erase-state.js";
import { adapterIdentity, ensureInternalTable, registerAdapterWrapper } from "./internal-tables.js";
import {
  commitEventSealKeys,
  MIN_COMMIT_EVENT_SECRET_LENGTH,
  sealCommitEvent,
  type CommitEventSealKeys,
} from "./commit-event-seal.js";

export const COMMIT_EVENT_OUTBOX_TABLE = "__datafn_commit_events";
export const COMMIT_EVENT_FENCE_TABLE = "__datafn_commit_event_fences";

/**
 * Marks the commit events plugin among the server's plugins. Deliberately not
 * `Symbol.for`: only `datafnCommitEventsPlugin` mints the plugin, so its
 * configuration is always validated and its secret never stored on it.
 */
export const DATAFN_COMMIT_EVENTS_CAPABILITY: unique symbol = Symbol("datafn.commit-events");

const MAX_EVENT_TYPE_LENGTH = 200;

/** Hash exact UTF-8 namespace bytes so database collations cannot fold distinct namespaces together. */
export function commitEventNamespaceKey(namespace: string): string {
  if (typeof namespace !== "string" || LONE_SURROGATE.test(namespace)) {
    invalidCommitEvents("a commit event namespace must be a well-formed string (no lone surrogates)");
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
  /** The row as it was stored just before the delete, protected by the deleting transaction. */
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
  /**
   * Seals every event, and verifies every cleanup decision, so a drain never
   * acts on an outbox row changed outside DataFn. At least 32 characters;
   * the drainer gets the same value. A list rotates: its first secret seals
   * new events and decisions, and every one of them verifies stored rows.
   */
  secret: string | readonly string[];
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
  "The write could not complete its commit-event capture; retry it";

/** `capturing` is false for a write without commit events that could not read or store its result. */
export function commitEventsUnavailable(error: unknown, capturing = true): DatafnCommitEventsError {
  if (error instanceof DatafnCommitEventsError && error.code === "DATAFN_COMMIT_EVENTS_UNAVAILABLE") return error;
  return new DatafnCommitEventsError(
    "DATAFN_COMMIT_EVENTS_UNAVAILABLE",
    capturing ? COMMIT_EVENTS_UNAVAILABLE_MESSAGE : "The write could not store its result; retry it",
    { cause: error },
  );
}

/** Whether `error` is a commit-event fence or bootstrap failure, which a retry of the write may not hit. */
export function isCommitEventsUnavailable(error: unknown): boolean {
  return error instanceof DatafnCommitEventsError && error.code === "DATAFN_COMMIT_EVENTS_UNAVAILABLE";
}

export function isCommitEventsInvalid(error: unknown): error is DatafnCommitEventsError {
  return error instanceof DatafnCommitEventsError &&
    (error.code === "DATAFN_COMMIT_EVENTS_INVALID" ||
      error.code === "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH" ||
      error.code === "DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER");
}

const COMMIT_EVENTS_WRAPPED = Symbol.for("datafn.commitEvents.wrapped");

/** Whether the write running on `db` reports watched deletes to commit events. */
export function hasCommitEvents(db: Adapter): boolean {
  return Boolean((db as unknown as CommitEventAdapter)[COMMIT_EVENTS_WRAPPED]);
}

interface CommitEventAdapter {
  [COMMIT_EVENTS_WRAPPED]?: ReadonlySet<string>;
}

export function watchesCommitEventDeletes(db: Adapter, resource: string): boolean {
  return (db as unknown as CommitEventAdapter)[COMMIT_EVENTS_WRAPPED]?.has(resource) ?? false;
}

export function commitEventRowId(row: Record<string, unknown>): string | undefined {
  return typeof row.id === "string" && row.id.length > 0 ? row.id : undefined;
}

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
    `Cannot delete: relation "${relation}" reaches a ${resource} row without a usable id, so DataFn cannot guarantee its commit event. ` +
      `Give the row an id or remove it first`,
  );
}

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

export function invalidCommitEvents(message: string): never {
  throw new DatafnCommitEventsError("DATAFN_COMMIT_EVENTS_INVALID", message);
}

/** The seal keys of `secret`; throws DATAFN_COMMIT_EVENTS_INVALID (without the secret) when it is unusable. */
export function requireCommitEventSealKeys(secret: unknown, owner: string): CommitEventSealKeys {
  const keys = commitEventSealKeys(secret);
  if (!keys) {
    invalidCommitEvents(
      `${owner} needs a secret: a string of at least ${MIN_COMMIT_EVENT_SECRET_LENGTH} characters, or a non-empty list of them`,
    );
  }
  return keys;
}

const SEAL_KEYS = new WeakMap<DatafnCommitEventsConfig, CommitEventSealKeys>();

function sealKeysOf(config: DatafnCommitEventsConfig): CommitEventSealKeys {
  const keys = SEAL_KEYS.get(config);
  if (!keys) invalidCommitEvents("commit events must be installed with datafnCommitEventsPlugin");
  return keys;
}

/** Roll back if a column truncates or changes an event's stored identity or payload. */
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
  if (!config || typeof config.onDelete !== "function") invalidCommitEvents("commit events need an onDelete function");
  if (!Array.isArray(config.resources) || config.resources.length === 0) {
    invalidCommitEvents("commit events need at least one resource");
  }
  for (const resource of config.resources) {
    if (typeof resource !== "string" || resource.length === 0) invalidCommitEvents("commit event resources must be non-empty strings");
  }
  const keys = requireCommitEventSealKeys(config.secret, "datafnCommitEventsPlugin");
  // The secret stays out of the plugin object: only the keys map holds it.
  const frozen = Object.freeze({
    resources: Object.freeze([...config.resources]),
    onDelete: config.onDelete,
  }) as DatafnCommitEventsConfig;
  SEAL_KEYS.set(frozen, keys);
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
    if (found) invalidCommitEvents("only one commit events plugin can be installed; list every resource in one plugin");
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

/** Reject database cascades that could bypass DataFn on watched tables. */
export function assertCommitEventsSchema(
  schema: Pick<DatafnSchema, "relations" | "relationIntegrity">,
  config: Pick<DatafnCommitEventsConfig, "resources">,
): void {
  const watched = new Set(config.resources);
  for (const relation of schema.relations ?? []) {
    if ((relation.integrity ?? schema.relationIntegrity ?? "application") !== "database") continue;
    const name = relation.relation ?? relation.inverse ?? relation.type;
    const refuse = (resource: string): never =>
      invalidCommitEvents(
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

/** Whether `db` can run the callback-style transactions commit events need. */
export function supportsCommitEventTransactions(db: Adapter): boolean {
  return db.capabilities?.transactions?.supported !== false && typeof db.transaction === "function";
}

const DELETE_IMAGE_UNAVAILABLE =
  "This database adapter cannot guarantee the deleted row image required for commit events";
const protectedDeleteTransactions = new WeakMap<Adapter, boolean>();

function unsupportedDeleteImage(): DatafnCommitEventsError {
  return new DatafnCommitEventsError("DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER", DELETE_IMAGE_UNAVAILABLE);
}

export function canProtectCommitEventDeletes(db: Adapter): boolean {
  const dialect = db.rawSql?.dialect;
  // PostgreSQL deletes through the adapter's transaction-scoped
  // `deleteManyReturning`, which the transaction adapter proves per write.
  // MySQL and other SQL dialects cannot return the removed rows.
  const transactions = db.capabilities?.transactions;
  return (db.id === "memory" && !dialect) ||
    (dialect === "postgres" && transactions?.supported !== false && typeof db.transaction === "function");
}

export function assertCommitEventDeleteSupport(db: Adapter): void {
  if (!canProtectCommitEventDeletes(db)) throw unsupportedDeleteImage();
}

type DeleteReturningAdapter = Adapter & {
  deleteManyReturning?: <T = Record<string, unknown>>(params: Parameters<Adapter["deleteMany"]>[0]) => Promise<T[]>;
};

export async function runCommitEventTransaction<T>(
  db: Adapter,
  { captureDeletes, fenceNamespace, eraseFence }: {
    captureDeletes: boolean;
    fenceNamespace?: string;
    eraseFence?: NamespaceWriteFence;
  },
  run: (tx: Adapter) => Promise<T>,
): Promise<T> {
  if (captureDeletes) assertCommitEventDeleteSupport(db);
  const transactions = db.capabilities?.transactions;
  const postgres = db.rawSql?.dialect === "postgres";
  const supportsReadCommitted =
    transactions?.configurableIsolation === true && transactions.isolation?.includes("read_committed") === true;
  const options = fenceNamespace !== undefined && postgres && supportsReadCommitted
    ? { isolationLevel: "read_committed" as const }
    : undefined;
  return runNamespaceWriteTransaction(db, eraseFence, async (tx) => {
    if (captureDeletes) verifyCommitEventDeleteTransaction(db, tx);
    if (fenceNamespace !== undefined) await takeCommitEventFence(tx, fenceNamespace);
    if (!captureDeletes) return run(tx);
    // Delivery opens its own transactions using the parent adapter's capabilities.
    protectedDeleteTransactions.set(tx, !postgres || supportsReadCommitted);
    try {
      return await run(tx);
    } finally {
      protectedDeleteTransactions.delete(tx);
    }
  }, options);
}

function verifyCommitEventDeleteTransaction(db: Adapter, tx: Adapter): void {
  if (db.id !== tx.id || db.rawSql?.dialect !== tx.rawSql?.dialect) throw unsupportedDeleteImage();
  if (tx.rawSql?.dialect !== "postgres" && !(tx.id === "memory" && !tx.rawSql?.dialect)) throw unsupportedDeleteImage();
  // Wrappers that hide the operation cannot prove the removed row image.
  if (tx.rawSql?.dialect === "postgres" && typeof (tx as DeleteReturningAdapter).deleteManyReturning !== "function") {
    throw unsupportedDeleteImage();
  }
}

/** Deadlocks, serialization failures, lock or statement timeouts and lost connections. */
function isTransientDatabaseFailure(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 4 && typeof cause === "object" && cause !== null; depth++) {
    const code = "code" in cause ? String(cause.code) : "";
    if (["40001", "40P01", "55P03", "57014"].includes(code) || code.startsWith("08")) return true;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
}

const OUTBOX_COLUMNS_READY = new WeakMap<object, Promise<void>>();
const FENCE_ROWS_READY = new WeakMap<object, Set<string>>();

/** Prepare the outbox and fence before beginning a transaction (DDL can implicitly commit). */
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
      invalidCommitEvents(
        `Commit events need a transactional table engine on MySQL: ${table} uses ${engine || "an unknown engine"}, ` +
          "so its rows would not roll back with the write and its fence would not lock. Convert it with " +
          `ALTER TABLE ${table} ENGINE = InnoDB`,
      );
    }
  }
}

const SEAL_COLUMNS = ["event_seal", "decision_seal"] as const;

/**
 * Adds the seal columns to a PostgreSQL outbox created before they existed
 * (CREATE TABLE IF NOT EXISTS keeps an older table as it is). Unsealed rows
 * left in such a table fail verification and are isolated by the drainer.
 * Only PostgreSQL and the schemaless memory adapter can capture events.
 */
async function addSealColumns(db: Adapter): Promise<void> {
  const rawSql = db.rawSql;
  if (rawSql?.dialect !== "postgres") return;
  for (const column of SEAL_COLUMNS) {
    const present = await rawSql.query(
      `SELECT 1 AS present FROM pg_attribute WHERE attrelid = to_regclass('"${COMMIT_EVENT_OUTBOX_TABLE}"') ` +
        `AND attname = '${column}' AND NOT attisdropped`,
    );
    // Only when the catalog lacks it, so later starts never need the ALTER lock.
    if (present.length === 0) {
      await rawSql.execute(`ALTER TABLE "${COMMIT_EVENT_OUTBOX_TABLE}" ADD COLUMN IF NOT EXISTS "${column}" text`);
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
      await addSealColumns(db);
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
 * of its fence row, held locked until `tx` ends. DataFn writes take it first
 * while commit events are installed, and a drain takes it before calling
 * `resolve`, so the two never interleave. An application that writes
 * references outside DataFn calls `ensureCommitEventTables(db, namespace)`
 * before such a transaction and this as its first statement. A failure throws
 * DATAFN_COMMIT_EVENTS_UNAVAILABLE; retry the transaction.
 */
export async function takeCommitEventFence(tx: Pick<Adapter, "internal">, namespace: string): Promise<void> {
  commitEventNamespaceKey(namespace);
  try {
    await holdOrCreateFence(tx, namespace);
  } catch (error) {
    throw commitEventsUnavailable(error);
  }
}

async function holdOrCreateFence(tx: Pick<Adapter, "internal">, namespace: string): Promise<void> {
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
export async function updateCommitEventFence(tx: Pick<Adapter, "internal">, fenceId: string, now: string): Promise<boolean> {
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
    invalidCommitEvents("a commit event needs a non-empty type");
  }
  if (event.type.length > MAX_EVENT_TYPE_LENGTH) invalidCommitEvents(`a commit event type is at most ${MAX_EVENT_TYPE_LENGTH} characters`);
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
  if (payload === undefined) invalidCommitEvents(COMMIT_EVENT_PAYLOAD_NOT_JSON);
  return { type: event.type, payload };
}

/** Forgets that the fence row `fenceId` exists, so the next ensure checks again. */
export function forgetCommitEventFenceRow(db: Adapter, fenceId: string): void {
  FENCE_ROWS_READY.get(adapterIdentity(db))?.delete(fenceId);
}

async function insertCommitEvent(
  tx: Adapter,
  keys: CommitEventSealKeys,
  namespace: string,
  resource: string,
  recordId: string,
  { type, payload }: { type: string; payload: string },
): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const namespaceKey = commitEventNamespaceKey(namespace);
  // The event's identity, which the write commits and the drainer verifies
  // against its seal; each must be stored exactly.
  const identity = {
    id,
    namespace,
    namespace_key: namespaceKey,
    type,
    resource,
    record_id: recordId,
    payload,
    state: "queued",
    created_at: now,
    event_seal: sealCommitEvent(keys, {
      id, namespace, namespaceKey, type, resource, recordId, payload, createdAt: now,
    }),
    decision: "",
    decision_seal: "",
  };
  let stored: Record<string, unknown> | null;
  try {
    await tx.internal.create(COMMIT_EVENT_OUTBOX_TABLE, {
      ...identity,
      generation: 0,
      fence_token: "",
      attempts: 0,
      next_attempt_at: now,
      last_error: "",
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
  // The initial counters and due time are not sealed: check them as written too.
  const initial: Record<string, string> = { generation: "0", attempts: "0", next_attempt_at: now };
  for (const [column, value] of Object.entries(initial)) {
    if (String(stored?.[column] ?? "") !== value) {
      throw new DatafnCommitEventsError(
        "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH",
        `The database did not store the commit event's ${column} as written`,
      );
    }
  }
  return id;
}

type DeleteParams = Parameters<Adapter["delete"]>[0];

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
  const keys = sealKeysOf(config);

  const report = async (resource: string, id: string, row: Record<string, unknown>) => {
    let open = true;
    const enqueues: Array<Promise<string>> = [];
    // Serialize enqueues and stop after the first failure. On engines that
    // roll back immediately, queued statements could otherwise run in autocommit.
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
              return insertCommitEvent(db, keys, namespace, resource, id, input);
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
    // Settle every enqueue before leaving the transaction. A storage failure
    // stays retryable even if the hook caught or wrapped the rejection.
    const settled = await Promise.allSettled(enqueues);
    const failure = enqueueFailure as { error: unknown } | null;
    if (failure && isCommitEventsUnavailable(failure.error)) throw failure.error;
    if (hookFailure) throw hookFailure.error;
    const failed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failed) throw failed.reason;
  };

  const deleteWatched = async (p: DeleteParams, firstMatchOnly = false): Promise<number> => {
    if (!inTransaction) {
      throw new DatafnCommitEventsError(
        "DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS",
        COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
      );
    }
    const canDeliver = protectedDeleteTransactions.get(db);
    if (canDeliver === undefined) throw unsupportedDeleteImage();
    // The PostgreSQL drainer requires READ COMMITTED to process captured deletes.
    if (!canDeliver) {
      throw commitEventsUnavailable(new Error("PostgreSQL commit-event delivery requires READ COMMITTED"));
    }
    const returning = (db as DeleteReturningAdapter).deleteManyReturning;
    if (db.rawSql?.dialect === "postgres") {
      if (typeof returning !== "function") throw unsupportedDeleteImage();
      // One statement removes the rows and returns the images it removed.
      const deleted = await returning.call(db, p).catch((error: unknown) => {
        // Constraint violations and adapter refusals are not retryable storage failures.
        throw isTransientDatabaseFailure(error) ? commitEventsUnavailable(error) : error;
      });
      const images = deleted.map((row) => {
        const id = commitEventRowId(row as Record<string, unknown>);
        if (id === undefined) throw commitEventsWatchedRowUnidentified(p.model);
        return { id, row: row as Record<string, unknown> };
      });
      for (const { id, row } of images) await report(p.model, id, row);
      return images.length;
    }
    const rows = await db.findMany<Record<string, unknown>>(p).catch((error) => {
      throw commitEventsUnavailable(error);
    });
    // The memory adapter's `delete` removes the first match only.
    const matched = (firstMatchOnly ? rows.slice(0, 1) : rows).map((row) => {
      const id = commitEventRowId(row);
      if (id === undefined) throw commitEventsWatchedRowUnidentified(p.model);
      return { id, row };
    });
    let removed = 0;
    for (const [index, { id, row }] of matched.entries()) {
      const where: DeleteParams["where"] = [...(p.where ?? []), { field: "id", operator: "eq", value: id }];
      // A previous statement's trigger can update a later match inside this
      // transaction. Refresh its image and predicate before deleting it.
      const record = index === 0 ? row : await db.findOne<Record<string, unknown>>({ ...p, where }).catch((error) => {
        throw commitEventsUnavailable(error);
      });
      if (!record) continue;
      if (commitEventRowId(record) !== id) throw commitEventsWatchedRowUnidentified(p.model);
      const count = await db.deleteMany({ ...p, where }).catch((error) => { throw commitEventsUnavailable(error); });
      if (count === 0) continue;
      if (count !== 1) invalidCommitEvents("The adapter could not identify which row was deleted for a commit event");
      removed++;
      await report(p.model, id, record);
    }
    return removed;
  };

  const target = db as Adapter & Record<string, unknown>;
  const overrides: Record<string, (...args: any[]) => Promise<unknown>> = {
    async delete(p: DeleteParams) {
      if (!watched.has(p.model)) return db.delete(p);
      if (!p.where?.length) throw new Error("delete requires a non-empty where clause; use deleteMany to delete all rows");
      await deleteWatched(p, true);
    },
    async deleteMany(p: DeleteParams) {
      if (!watched.has(p.model)) return db.deleteMany(p);
      return deleteWatched(p);
    },
  };
  const wrapped = new Proxy(target, {
    get(obj, key) {
      if (key === COMMIT_EVENTS_WRAPPED) return watched;
      const value = Reflect.get(obj, key, obj);
      if (typeof value !== "function") return value;
      if (typeof key === "string" && Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
      return value.bind(obj);
    },
  });
  registerAdapterWrapper(wrapped, db);
  return wrapped;
}

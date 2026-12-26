/**
 * DATA-98: the durable state of a namespace erase, in reserved rows of
 * `__datafn_meta`. Their `namespace` is NULL, so no lookup of a namespace's
 * sequence row (`namespace = ?`) matches them; the table is never pruned, and
 * no client writes it. Rows (`id`, value in `next_server_seq`):
 *
 * - `erase:<ns>`: the erase generation, odd while an erase runs, even once
 *   it has finished; kept after the erase, like the sequence counter. Each
 *   call takes a generation of its own, so a call another one has superseded
 *   can tell (see assertEraseOwner in namespace-erase.ts).
 * - `erase-fence:<ns>`: the row locked by transaction writers and by the
 *   start and end of a transactional erase.
 * - `erase-start:<generation>:<ns>`: the change-log sequence the namespace
 *   stood at when the erase began, carried to each later call's generation
 *   and written before the generation is claimed. It names the erase, so a
 *   retry continues only the tombstone cursors that erase saved.
 * - `erase-scrub:<scope>:<ns>`: the last delete change whose payload an
 *   erase has stripped under the schema's join keys `scope` (see
 *   scrubDeleteChanges). A stripped payload stays stripped, so it is kept and
 *   a later erase under the same join keys continues from it.
 *
 * Every SQL adapter stores these logical IDs as lowercase digests under
 * `erase-v2:`, so adapters that share a database read each other's state.
 * Legacy IDs are read only when the stored ID matches exactly.
 *
 * A clone reads the generation before its first read and after its last and
 * is refused when an erase ran in between (see executeClone): it would hold a
 * tombstoned row with a cursor past the tombstone. With clones refused, a
 * retry can skip the rows an earlier call tombstoned and still reach every
 * replica, so each call makes durable progress.
 */
import { createHash } from "node:crypto";
import type { Adapter, TransactionAdapter } from "@superfunctions/db";
import { ensureInternalTable } from "./execution/internal-tables.js";
import { withAdapterNamespaceLock } from "./execution/sync/namespace-lock.js";

const META_TABLE = "__datafn_meta";
const CHANGES_TABLE = "__datafn_changes";
type FenceDb = Pick<Adapter, "id" | "capabilities" | "internal" | "rawSql">;

const generationId = (namespace: string) => `erase:${namespace}`;
const startId = (namespace: string, generation: number) => `erase-start:${generation}:${namespace}`;
const scrubId = (namespace: string, scope: string) => `erase-scrub:${scope}:${namespace}`;
/** Serializes this process's state transitions (the memory adapter's create replaces a row). */
const lockKey = (namespace: string) => `\u0000namespace-erase:${namespace}`;

/** Whether a transaction started on an adapter that reports transactions: its driver may refuse every one. */
const transactionsStart = new WeakMap<object, boolean>();

/** The Prisma adapter has no `rawSql` to verify the fence with, so it takes none. */
export function supportsNamespaceEraseFence(db: FenceDb): boolean {
  return db.id !== "memory" && db.id !== "prisma" && db.capabilities?.transactions?.supported === true &&
    transactionsStart.get(db) !== false;
}

/**
 * Starts one transaction per adapter, before any write. Only a driver's own
 * refusal to start it (kysely-d1's or Drizzle neon-http's, say) turns the fence
 * off: a failure with a database or network error code anywhere in its causes,
 * or without that text, proves nothing.
 */
export async function probeNamespaceEraseFence(db: Adapter): Promise<void> {
  if (!supportsNamespaceEraseFence(db) || transactionsStart.has(db)) return;
  let started = false;
  try {
    await db.transaction(async () => { started = true; });
    transactionsStart.set(db, true);
  } catch (error) {
    let refused = !started && /not (supported|implemented)|^no transactions support in /i.test(String((error as Error)?.message));
    let cause = error as { code?: unknown; cause?: unknown } | undefined;
    for (let depth = 0; refused && cause; depth++, cause = cause.cause as typeof cause) {
      refused = cause.code === undefined && depth < 10;
    }
    if (refused) transactionsStart.set(db, false);
  }
}

/**
 * Lowercase ASCII keys fit MySQL's bounded primary keys and compare the same
 * under case folding. The format never depends on transaction support: a
 * database can be reopened through an adapter that lacks it.
 */
export function namespaceEraseStorageId(db: FenceDb, legacyId: string): string {
  return db.id === "memory" ? legacyId : `erase-v2:${createHash("sha256").update(JSON.stringify(legacyId)).digest("hex")}`;
}

const fenceId = (db: FenceDb, namespace: string) => namespaceEraseStorageId(db, `erase-fence:${namespace}`);
const fencedAdapters = new WeakSet<Adapter>();

export function enableNamespaceEraseFence(db: Adapter): void {
  if (supportsNamespaceEraseFence(db)) fencedAdapters.add(db);
}

/** Whether every write through `db` must hold the erase fence, so none may run outside a transaction. */
export function requiresNamespaceEraseFence(db: Adapter): boolean {
  return fencedAdapters.has(db) && supportsNamespaceEraseFence(db);
}

export interface NamespaceWriteFence {
  namespace: string;
  generation: number;
}

export class NamespaceEraseFenceError extends Error {
  constructor(
    readonly code: "CONFLICT" | "INTERNAL",
    message: string,
    readonly retryable: boolean,
    readonly cause?: unknown,
  ) {
    super(message);
  }
}

export class NamespaceEraseWriteConflict extends NamespaceEraseFenceError {
  constructor() {
    super("CONFLICT", "The namespace is being erased; retry the write after the erase completes", true);
  }
}

function unsupportedFence(reason = ""): NamespaceEraseFenceError {
  return new NamespaceEraseFenceError(
    "INTERNAL", `Could not verify a transactional DataFn namespace erase fence${reason}`, false,
  );
}

/**
 * Nothing is written before the fence is held, so any failure to take it is
 * retryable: a client drops a queued edit on a final refusal. Only a refusal
 * known to be permanent (`unsupportedFence`) is final.
 */
function fenceAcquisitionError(cause: unknown): NamespaceEraseFenceError {
  if (cause instanceof NamespaceEraseFenceError) return cause;
  return new NamespaceEraseFenceError(
    "INTERNAL", "Could not acquire the DataFn namespace erase fence; retry the write", true, cause,
  );
}

const SERIALIZATION_FAILURES = new Set(["40001", "40P01", "ER_LOCK_DEADLOCK", "1213", "P2034"]);

function isSerializationFailure(error: unknown): boolean {
  for (let depth = 0; depth < 5 && error && typeof error === "object"; depth++) {
    const { code, meta, cause } = error as { code?: unknown; meta?: { code?: unknown }; cause?: unknown };
    if (SERIALIZATION_FAILURES.has(String(code === "P2010" ? meta?.code : code))) return true;
    error = cause;
  }
  return false;
}

type TransactionalWriteTable = "__datafn_idempotency" | "__datafn_changes";

async function assertTransactionalTable(
  raw: NonNullable<Adapter["rawSql"]>,
  table: "__datafn_meta" | TransactionalWriteTable,
): Promise<void> {
  const [row] = await raw.query(`SHOW CREATE TABLE \`${table}\``);
  const ddl = row?.["Create Table"];
  // SHOW CREATE describes the actual table this session resolves, including
  // temporary shadow tables, which cannot coordinate separate connections.
  if (typeof ddl !== "string" || !ddl.startsWith("CREATE TABLE ") || !/\n\) ENGINE=InnoDB(?:\s|$)/i.test(ddl)) {
    throw table === META_TABLE
      ? unsupportedFence()
      : new NamespaceEraseFenceError(
        "INTERNAL", `The DataFn ${table === CHANGES_TABLE ? "change log" : "mutation receipt"} table must use InnoDB`, false,
      );
  }
}

export async function verifyNamespaceReceiptTransaction(
  tx: Adapter,
  table: TransactionalWriteTable = "__datafn_idempotency",
): Promise<void> {
  const raw = tx.rawSql;
  if (raw?.dialect !== "mysql") return;
  // Referencing the table holds its metadata lock through commit, which keeps
  // the engine unchanged between verification and the write to the table.
  try {
    await raw.query(`SELECT id FROM \`${table}\` LIMIT 0`);
    await assertTransactionalTable(raw, table);
  } catch (error) {
    throw fenceAcquisitionError(error);
  }
}

/** Prepare outside the transaction because MySQL DDL can implicitly commit it. */
export async function prepareNamespaceEraseFence(db: Adapter, namespace: string): Promise<void> {
  const raw = db.rawSql;
  if (!raw) throw unsupportedFence(": the database adapter reports transactions but has no rawSql");
  try {
    await ensureInternalTable(db, META_TABLE);
    if (raw.dialect === "mysql") {
      await assertTransactionalTable(raw, META_TABLE);
      // Lock an existing generation row. An absent key would lock an InnoDB
      // index gap and could block unrelated sequence or namespace inserts.
      await prepareMetaRow(db, namespaceEraseStorageId(db, generationId(namespace)));
    }
    await prepareMetaRow(db, fenceId(db, namespace));
  } catch (error) {
    throw fenceAcquisitionError(error);
  }
}

async function prepareMetaRow(db: Adapter, id: string): Promise<void> {
  if (await readValue(db, id) !== undefined) return;
  try {
    await db.internal.create(META_TABLE, { id, namespace: null, next_server_seq: 0 });
  } catch (error) {
    if (await readValue(db, id) === undefined) throw error;
  }
}

async function takeNamespaceEraseFence(tx: TransactionAdapter, namespace: string): Promise<number> {
  const id = fenceId(tx, namespace);
  const raw = tx.rawSql;
  if (!raw) throw unsupportedFence();
  if (raw.dialect === "mysql") {
    // This also holds a metadata lock, so ALTER TABLE cannot change the
    // engine between its verification and the writer transaction's commit.
    const [row] = await raw.query("SELECT id FROM `__datafn_meta` WHERE id = ? FOR UPDATE", [id]);
    await assertTransactionalTable(raw, META_TABLE);
    if (row?.id !== id) throw unsupportedFence();
  } else {
    const changed = await tx.internal.update(META_TABLE, [{ field: "id", op: "eq", value: id }], { next_server_seq: 0 });
    if (changed !== 1 || await readValue(tx, id) === undefined) throw unsupportedFence();
  }
  return (await readGeneration(tx, namespace, true)).generation;
}

/** Observe one generation outside every transaction attempt. */
export async function prepareNamespaceWriteFence(db: Adapter, namespace: string): Promise<NamespaceWriteFence | undefined> {
  await probeNamespaceEraseFence(db);
  if (!requiresNamespaceEraseFence(db)) return undefined;
  await prepareNamespaceEraseFence(db, namespace);
  let generation: number;
  try {
    generation = await namespaceEraseGeneration(db, namespace, true);
  } catch (error) {
    throw fenceAcquisitionError(error);
  }
  if (generation % 2 === 1) throw new NamespaceEraseWriteConflict();
  return { namespace, generation };
}

type TransactionOptions = Parameters<Adapter["transaction"]>[1];

/** Runs `work` on `db`, or in a transaction of it that holds the erase fence for one generation. */
export type NamespaceEraseOwnedWrite = <T>(
  db: Adapter,
  work: (tx: Adapter) => Promise<T>,
  options?: TransactionOptions,
  replayable?: boolean,
) => Promise<T>;

/**
 * Retries serialization failures only before entering the caller's callback,
 * or in it too when `replayable`: the callback then has no effect outside the
 * transaction the database rolled back.
 */
export async function runNamespaceFenceTransaction<T>(
  db: Adapter,
  namespace: string,
  work: (tx: Adapter, generation: number) => Promise<T>,
  options?: TransactionOptions,
  replayable = false,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let enteredWrite = false;
    try {
      return await db.transaction(async (tx) => {
        if (tx.rawSql?.dialect !== db.rawSql?.dialect) throw unsupportedFence();
        const generation = await takeNamespaceEraseFence(tx, namespace);
        enteredWrite = true;
        return work(tx as unknown as Adapter, generation);
      }, options);
    } catch (error) {
      if ((!enteredWrite || replayable) && attempt < 3 && isSerializationFailure(error)) continue;
      throw enteredWrite ? error : fenceAcquisitionError(error);
    }
  }
}

export async function runNamespaceWriteTransaction<T>(
  db: Adapter,
  fence: NamespaceWriteFence | undefined,
  work: (tx: Adapter) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  if (!fence) return db.transaction((tx) => work(tx as unknown as Adapter), options);
  return runNamespaceFenceTransaction(db, fence.namespace, (tx, generation) => {
    if (generation !== fence.generation) throw new NamespaceEraseWriteConflict();
    return work(tx);
  }, options);
}

/** One call's erase of a namespace: its generation and the sequence the erase began at. */
export interface RunningNamespaceErase {
  generation: number;
  startSeq: number;
}

async function readValue(db: FenceDb, id: string, current = false): Promise<number | undefined> {
  // A locking read sees the generation this fence protects even if the MySQL
  // transaction established a repeatable-read snapshot before taking the lock.
  const row = current && db.rawSql?.dialect === "mysql"
    ? (await db.rawSql.query("SELECT id, namespace, next_server_seq FROM `__datafn_meta` WHERE id = ? FOR UPDATE", [id]))[0]
    : await db.internal.findOne(META_TABLE, [{ field: "id", op: "eq", value: id }]);
  return metaValue(row, id);
}

/** The value of `row` when it is exactly `id`'s: a case-insensitive collation also matches others. */
function metaValue(row: Record<string, unknown> | null | undefined, id: string): number | undefined {
  if (row?.id !== id || row.namespace !== null) return undefined;
  const value = Number(row.next_server_seq);
  return Number.isFinite(value) ? value : 0;
}

async function readStateValue(db: FenceDb, legacyId: string): Promise<number | undefined> {
  const id = namespaceEraseStorageId(db, legacyId);
  // Leave legacy state intact. Once a new start or scrub cursor is stored, it
  // takes precedence. Old start rows can still resume an erase.
  return (await readValue(db, id)) ?? (id !== legacyId ? await readValue(db, legacyId) : undefined);
}

/**
 * The namespace's erase generation, and the value stored under its current key
 * (the one a compare-and-set replaces). An earlier release writes only the
 * legacy row, so the higher of the two counts. Only the current key is read
 * with a lock: locking an absent legacy row would lock an InnoDB index gap.
 */
async function readGeneration(db: FenceDb, namespace: string, current = false): Promise<{ stored?: number; generation: number }> {
  const legacyId = generationId(namespace);
  const id = namespaceEraseStorageId(db, legacyId);
  let stored: number | undefined;
  let legacy: number | undefined;
  if (current || id === legacyId) {
    stored = await readValue(db, id, current);
    if (id !== legacyId) legacy = await readValue(db, legacyId);
  } else {
    for (const row of await db.internal.findMany(META_TABLE, [{ field: "id", op: "in", value: [id, legacyId] }])) {
      stored ??= metaValue(row, id);
      legacy ??= metaValue(row, legacyId);
    }
  }
  return { stored, generation: Math.max(stored ?? 0, legacy ?? 0) };
}

async function writeValue(db: Adapter, id: string, value: number, owned: NamespaceEraseOwnedWrite): Promise<void> {
  // A transaction each: a failed insert aborts a PostgreSQL one, and an update
  // of an absent row keeps an InnoDB gap lock that the insert could deadlock on.
  const update = () => owned(db, (tx) =>
    tx.internal.update(META_TABLE, [{ field: "id", op: "eq", value: id }], { next_server_seq: value }));
  if (await update() > 0) return;
  try {
    await owned(db, (tx) => tx.internal.create(META_TABLE, { id, namespace: null, next_server_seq: value }));
  } catch (error) {
    // Another call created it first.
    if (await update() === 0) throw error;
  }
}

/** The erase generation of `namespace`: odd while an erase runs, 0 if none ever ran. */
export async function namespaceEraseGeneration(db: Adapter, namespace: string, prepared = false): Promise<number> {
  if (!prepared) await ensureInternalTable(db, META_TABLE);
  return (await readGeneration(db, namespace)).generation;
}

/**
 * Whether an erase has claimed the namespace since `fence` was prepared. False
 * with a warning when the state stays unreadable: only a clear answer counts.
 */
export async function namespaceErasedSince(db: Adapter, { namespace, generation }: NamespaceWriteFence): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await namespaceEraseGeneration(db, namespace, true) > generation;
    } catch (error) {
      if (attempt === 4) {
        console.warn("DataFn could not read the namespace erase state after a write", { error: String(error), namespace });
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

/** The namespace's latest change-log sequence (0 without changes). */
export async function latestChangeSeq(db: Adapter, namespace: string, prepared = false): Promise<number> {
  if (!prepared) await ensureInternalTable(db, CHANGES_TABLE);
  const [latest] = await db.internal.findMany(CHANGES_TABLE, [{ field: "namespace", op: "eq", value: namespace }], {
    orderBy: "-server_seq",
    limit: 1,
  });
  const seq = Number(latest?.server_seq ?? 0);
  return Number.isFinite(seq) ? seq : 0;
}

/**
 * Takes a new generation for this call's erase of `namespace`, before its
 * first tombstone: a running (interrupted or concurrent) erase is continued
 * from the sequence it began at, otherwise a new one begins at the
 * namespace's latest change.
 */
export async function beginNamespaceErase(db: Adapter, namespace: string, prepared = false): Promise<RunningNamespaceErase> {
  if (!prepared) await ensureInternalTable(db, META_TABLE);
  return await withAdapterNamespaceLock(db, lockKey(namespace), async () => {
    const id = namespaceEraseStorageId(db, generationId(namespace));
    for (;;) {
      const { stored, generation } = await readGeneration(db, namespace, prepared);
      // A start row missing (written by no claimant) is replaced by the latest
      // sequence: a later start only re-tombstones, never reads older changes.
      const startSeq = (generation % 2 === 1 ? await readStateValue(db, startId(namespace, generation)) : undefined) ??
        await latestChangeSeq(db, namespace, prepared);
      const next = generation % 2 === 1 ? generation + 2 : generation + 1;
      const start = namespaceEraseStorageId(db, startId(namespace, next));
      // The start goes first, so a claimed generation always has one; the
      // first writer's stays (a racing call claims the same generation). Read
      // without a lock: the row is usually absent, and two namespaces' erases
      // that both locked its InnoDB index gap would deadlock on the insert.
      const storedStart = await readValue(db, start);
      if (storedStart === undefined) {
        try {
          await db.internal.create(META_TABLE, { id: start, namespace: null, next_server_seq: startSeq });
        } catch (error) {
          if ((await readValue(db, start)) === undefined) throw error;
        }
      }
      // Compare-and-set, so each call owns the generation it took.
      let took = false;
      if (stored === undefined) {
        try {
          await db.internal.create(META_TABLE, { id, namespace: null, next_server_seq: next });
          took = true;
        } catch (error) {
          // Another call took it first.
          if ((await readValue(db, id, prepared)) === undefined) throw error;
        }
      } else {
        took = await db.internal.update(META_TABLE, [
          { field: "id", op: "eq", value: id },
          { field: "next_server_seq", op: "eq", value: stored },
        ], { next_server_seq: next }) > 0;
      }
      if (took) return { generation: next, startSeq: (await readValue(db, start)) ?? startSeq };
    }
  });
}

/** The last delete change an erase's payload scrub has finished (-1: none). */
export async function namespaceEraseScrubCursor(db: Adapter, namespace: string, scope: string): Promise<number> {
  return (await readStateValue(db, scrubId(namespace, scope))) ?? -1;
}

export async function saveNamespaceEraseScrubCursor(
  db: Adapter,
  namespace: string,
  scope: string,
  serverSeq: number,
  owned: NamespaceEraseOwnedWrite = (target, work) => work(target),
): Promise<void> {
  await writeValue(db, namespaceEraseStorageId(db, scrubId(namespace, scope)), serverSeq, owned);
}

/**
 * Marks `erase` finished, once its records and change payloads are gone.
 * Returns false when a later call took the erase over (it finishes it).
 */
export async function endNamespaceErase(db: Adapter, namespace: string, erase: RunningNamespaceErase): Promise<boolean> {
  return await withAdapterNamespaceLock(db, lockKey(namespace), () => endErase(db, namespace, erase));
}

async function endErase(db: Adapter, namespace: string, erase: RunningNamespaceErase): Promise<boolean> {
  // An earlier release's call takes the erase over in the legacy row alone.
  if ((await readGeneration(db, namespace)).generation !== erase.generation) return false;
  const ended = await db.internal.update(META_TABLE, [
    { field: "id", op: "eq", value: namespaceEraseStorageId(db, generationId(namespace)) },
    { field: "next_server_seq", op: "eq", value: erase.generation },
  ], { next_server_seq: erase.generation + 1 }) > 0;
  // The start rows of this erase's generations (kept while a slower call
  // could still be reading one to take the erase over) go once it ends.
  for (let generation = erase.generation; ended && generation > 0; generation -= 2) {
    const id = namespaceEraseStorageId(db, startId(namespace, generation));
    if (await db.internal.delete(META_TABLE, [{ field: "id", op: "eq", value: id }]) === 0) break;
  }
  return ended;
}

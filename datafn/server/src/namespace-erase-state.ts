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
 * Transactional adapters store these logical IDs as lowercase digests under
 * `erase-v2:`. Legacy IDs are read only when the stored ID matches exactly.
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

export function supportsNamespaceEraseFence(db: FenceDb): boolean {
  return db.id !== "memory" && db.capabilities?.transactions?.supported === true;
}

/** Lowercase ASCII keys fit MySQL's bounded primary keys and compare the same under case folding. */
export function namespaceEraseStorageId(db: FenceDb, legacyId: string): string {
  return supportsNamespaceEraseFence(db)
    ? `erase-v2:${createHash("sha256").update(JSON.stringify(legacyId)).digest("hex")}`
    : legacyId;
}

const fenceId = (db: FenceDb, namespace: string) => namespaceEraseStorageId(db, `erase-fence:${namespace}`);
const fencedAdapters = new WeakSet<Adapter>();

export function enableNamespaceEraseFence(db: Adapter): void {
  if (supportsNamespaceEraseFence(db)) fencedAdapters.add(db);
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

class NamespaceEraseWriteConflict extends NamespaceEraseFenceError {
  constructor() {
    super("CONFLICT", "The namespace is being erased; retry the write after the erase completes", true);
  }
}

function unsupportedFence(cause?: unknown): NamespaceEraseFenceError {
  return new NamespaceEraseFenceError(
    "INTERNAL", "Could not verify a transactional DataFn namespace erase fence", false, cause,
  );
}

function retryableFence(cause: unknown): NamespaceEraseFenceError {
  return new NamespaceEraseFenceError(
    "INTERNAL", "Could not acquire the DataFn namespace erase fence; retry the write", true, cause,
  );
}

const SERIALIZATION_FAILURES = new Set(["40001", "40P01", "ER_LOCK_DEADLOCK", "P2034"]);
const LOCK_TIMEOUTS = new Set(["55P03", "57014", "ER_LOCK_WAIT_TIMEOUT", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED"]);

function fenceFailure(error: unknown): "serialize" | "timeout" | undefined {
  for (let depth = 0; depth < 5 && error && typeof error === "object"; depth++) {
    const { code, cause } = error as { code?: string; cause?: unknown };
    if (code && SERIALIZATION_FAILURES.has(code)) return "serialize";
    if (code && LOCK_TIMEOUTS.has(code)) return "timeout";
    error = cause;
  }
}

async function assertTransactionalMetadata(raw: NonNullable<Adapter["rawSql"]>): Promise<void> {
  let ddl: unknown;
  try {
    const [row] = await raw.query("SHOW CREATE TABLE `__datafn_meta`");
    ddl = row?.["Create Table"];
  } catch (error) {
    if (fenceFailure(error)) throw error;
    throw unsupportedFence(error);
  }
  // SHOW CREATE describes the actual table this session resolves, including
  // temporary shadow tables, which cannot coordinate separate connections.
  if (typeof ddl !== "string" || !ddl.startsWith("CREATE TABLE ") || !/\n\) ENGINE=InnoDB(?:\s|$)/i.test(ddl)) {
    throw unsupportedFence();
  }
}

/** Prepare outside the transaction because MySQL DDL can implicitly commit it. */
export async function prepareNamespaceEraseFence(db: Adapter, namespace: string): Promise<void> {
  const raw = db.rawSql;
  if (!raw) throw unsupportedFence();
  try {
    await ensureInternalTable(db, META_TABLE);
    if (raw.dialect === "mysql") await assertTransactionalMetadata(raw);
    const id = fenceId(db, namespace);
    if (await readValue(db, id) !== undefined) return;
    try {
      await db.internal.create(META_TABLE, { id, namespace: null, next_server_seq: 0 });
    } catch (error) {
      if (await readValue(db, id) === undefined) throw error;
    }
  } catch (error) {
    if (fenceFailure(error)) throw retryableFence(error);
    throw error;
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
    await assertTransactionalMetadata(raw);
    if (row?.id !== id) throw unsupportedFence();
  } else if (await tx.internal.update(META_TABLE, [{ field: "id", op: "eq", value: id }], { next_server_seq: 0 }) !== 1) {
    throw unsupportedFence();
  }
  return (await readStateValue(tx, generationId(namespace))) ?? 0;
}

/** Observe one generation outside every transaction attempt. */
export async function prepareNamespaceWriteFence(db: Adapter, namespace: string): Promise<NamespaceWriteFence | undefined> {
  if (!fencedAdapters.has(db)) return undefined;
  await prepareNamespaceEraseFence(db, namespace);
  let generation: number;
  try {
    generation = await namespaceEraseGeneration(db, namespace, true);
  } catch (error) {
    if (fenceFailure(error)) throw retryableFence(error);
    throw error;
  }
  if (generation % 2 === 1) throw new NamespaceEraseWriteConflict();
  return { namespace, generation };
}

type TransactionOptions = Parameters<Adapter["transaction"]>[1];

/** Retry serialization only before entering a caller's write callback. */
export async function runNamespaceFenceTransaction<T>(
  db: Adapter,
  namespace: string,
  work: (tx: Adapter, generation: number) => Promise<T>,
  options?: TransactionOptions,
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
      const failure = enteredWrite ? undefined : fenceFailure(error);
      if (!failure) throw error;
      if (failure === "timeout" || attempt === 3) throw retryableFence(error);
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

async function readValue(db: FenceDb, id: string): Promise<number | undefined> {
  const row = await db.internal.findOne(META_TABLE, [{ field: "id", op: "eq", value: id }]);
  if (row?.id !== id || row.namespace !== null) return undefined;
  const value = Number(row.next_server_seq);
  return Number.isFinite(value) ? value : 0;
}

async function readStateValue(db: FenceDb, legacyId: string): Promise<number | undefined> {
  const id = namespaceEraseStorageId(db, legacyId);
  const value = await readValue(db, id);
  // Leave legacy state intact. Once a new generation or scrub cursor is
  // stored, it takes precedence. Old start rows can still resume an erase.
  return value ?? (id !== legacyId ? await readValue(db, legacyId) : undefined);
}

async function writeValue(db: Adapter, id: string, value: number): Promise<void> {
  if (await db.internal.update(META_TABLE, [{ field: "id", op: "eq", value: id }], { next_server_seq: value }) > 0) return;
  try {
    await db.internal.create(META_TABLE, { id, namespace: null, next_server_seq: value });
  } catch (error) {
    // Another call created it first.
    if (await db.internal.update(META_TABLE, [{ field: "id", op: "eq", value: id }], { next_server_seq: value }) === 0) throw error;
  }
}

/** The erase generation of `namespace`: odd while an erase runs, 0 if none ever ran. */
export async function namespaceEraseGeneration(db: Adapter, namespace: string, prepared = false): Promise<number> {
  if (!prepared) await ensureInternalTable(db, META_TABLE);
  return (await readStateValue(db, generationId(namespace))) ?? 0;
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
    const legacyId = generationId(namespace);
    const id = namespaceEraseStorageId(db, legacyId);
    for (;;) {
      const current = await readValue(db, id);
      const generation = current ?? (id !== legacyId ? await readValue(db, legacyId) : undefined) ?? 0;
      // A start row missing (written by no claimant) is replaced by the latest
      // sequence: a later start only re-tombstones, never reads older changes.
      const startSeq = (generation % 2 === 1 ? await readStateValue(db, startId(namespace, generation)) : undefined) ??
        await latestChangeSeq(db, namespace, prepared);
      const next = generation % 2 === 1 ? generation + 2 : generation + 1;
      const start = namespaceEraseStorageId(db, startId(namespace, next));
      // The start goes first, so a claimed generation always has one; the
      // first writer's stays (a racing call claims the same generation).
      if ((await readValue(db, start)) === undefined) {
        try {
          await db.internal.create(META_TABLE, { id: start, namespace: null, next_server_seq: startSeq });
        } catch (error) {
          if ((await readValue(db, start)) === undefined) throw error;
        }
      }
      // Compare-and-set, so each call owns the generation it took.
      let took = false;
      if (current === undefined) {
        try {
          await db.internal.create(META_TABLE, { id, namespace: null, next_server_seq: next });
          took = true;
        } catch (error) {
          // Another call took it first.
          if ((await readValue(db, id)) === undefined) throw error;
        }
      } else {
        took = await db.internal.update(META_TABLE, [
          { field: "id", op: "eq", value: id },
          { field: "next_server_seq", op: "eq", value: generation },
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

export async function saveNamespaceEraseScrubCursor(db: Adapter, namespace: string, scope: string, serverSeq: number): Promise<void> {
  await writeValue(db, namespaceEraseStorageId(db, scrubId(namespace, scope)), serverSeq);
}

/**
 * Marks `erase` finished, once its records and change payloads are gone.
 * Returns false when a later call took the erase over (it finishes it).
 */
export async function endNamespaceErase(db: Adapter, namespace: string, erase: RunningNamespaceErase): Promise<boolean> {
  return await withAdapterNamespaceLock(db, lockKey(namespace), () => endErase(db, namespace, erase));
}

async function endErase(db: Adapter, namespace: string, erase: RunningNamespaceErase): Promise<boolean> {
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

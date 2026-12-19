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
 * - `erase-fence:<ns>`: the transaction lock row. Its committed value is 0;
 *   transactional writers and erase steps update it before reading the generation.
 * - `erase-start:<generation>:<ns>`: the change-log sequence the namespace
 *   stood at when the erase began, carried to each later call's generation
 *   and written before the generation is claimed. It names the erase, so a
 *   retry continues only the tombstone cursors that erase saved.
 * - `erase-scrub:<scope>:<ns>`: the last delete change whose payload an
 *   erase has stripped under the schema's join keys `scope` (see
 *   scrubDeleteChanges). A stripped payload stays stripped, so it is kept and
 *   a later erase under the same join keys continues from it.
 *
 * The kind (and generation) come before the namespace, which may hold colons,
 * so no namespace's row id equals another's.
 *
 * A clone reads the generation before its first read and after its last and
 * is refused when an erase ran in between (see executeClone): it would hold a
 * tombstoned row with a cursor past the tombstone. With clones refused, a
 * retry can skip the rows an earlier call tombstoned and still reach every
 * replica, so each call makes durable progress.
 */
import type { Adapter } from "@superfunctions/db";
import { ensureInternalTable } from "./execution/internal-tables.js";
import { withAdapterNamespaceLock } from "./execution/sync/namespace-lock.js";

const META_TABLE = "__datafn_meta";
const CHANGES_TABLE = "__datafn_changes";

const generationId = (namespace: string) => `erase:${namespace}`;
const startId = (namespace: string, generation: number) => `erase-start:${generation}:${namespace}`;
const scrubId = (namespace: string, scope: string) => `erase-scrub:${scope}:${namespace}`;
const fenceId = (namespace: string) => `erase-fence:${namespace}`;
/** Serializes this process's state transitions (the memory adapter's create replaces a row). */
const lockKey = (namespace: string) => `\u0000namespace-erase:${namespace}`;

const fencedAdapters = new WeakSet<Adapter>();

export function supportsNamespaceEraseFence(db: Adapter): boolean {
  // Keep the legacy erase path for isolated, in-process memory databases.
  return db.id !== "memory" && db.capabilities?.transactions?.supported === true;
}

export function enableNamespaceEraseFence(db: Adapter): void {
  if (supportsNamespaceEraseFence(db)) fencedAdapters.add(db);
}

export interface NamespaceWriteFence {
  namespace: string;
  generation: number;
}

export const NAMESPACE_ERASE_RUNNING_MESSAGE = "The namespace is being erased; retry the write after the erase completes";

export class NamespaceEraseWriteConflict extends Error {
  constructor() {
    super(NAMESPACE_ERASE_RUNNING_MESSAGE);
  }
}

/** Prepare the lock outside a transaction. A concurrent creator can win the insert. */
export async function prepareNamespaceEraseFence(db: Adapter, namespace: string): Promise<void> {
  await ensureInternalTable(db, META_TABLE);
  const id = fenceId(namespace);
  if ((await readValue(db, id)) !== undefined) return;
  try {
    await db.internal.create(META_TABLE, { id, namespace: null, next_server_seq: 0 });
  } catch (error) {
    if ((await readValue(db, id)) === undefined) throw error;
  }
}

/** Take a row lock before the transaction establishes the generation it can see. */
export async function takeNamespaceEraseFence(tx: Adapter, namespace: string): Promise<number> {
  const where = [{ field: "id", op: "eq" as const, value: fenceId(namespace) }];
  // Change the value so adapters that report changed rows (MySQL) count the
  // update. Restoring it in this transaction leaves the lock held until commit.
  if (await tx.internal.update(META_TABLE, where, { next_server_seq: 1 }) !== 1 ||
      await tx.internal.update(META_TABLE, where, { next_server_seq: 0 }) !== 1) {
    throw new Error("Could not lock the DataFn namespace erase fence");
  }
  return namespaceEraseGeneration(tx, namespace, true);
}

/** Observe the generation outside the transaction so an erase that gets in first
 * (and even completes before the writer gets the lock) can refuse the write. */
export async function prepareNamespaceWriteFence(db: Adapter, namespace: string): Promise<NamespaceWriteFence | undefined> {
  if (!fencedAdapters.has(db)) return undefined;
  await prepareNamespaceEraseFence(db, namespace);
  const generation = await namespaceEraseGeneration(db, namespace, true);
  if (generation % 2 === 1) throw new NamespaceEraseWriteConflict();
  return { namespace, generation };
}

export async function assertNamespaceWriteFence(tx: Adapter, fence?: NamespaceWriteFence): Promise<void> {
  if (fence && await takeNamespaceEraseFence(tx, fence.namespace) !== fence.generation) {
    throw new NamespaceEraseWriteConflict();
  }
}

/** Prefer a fresh snapshot after waiting for the fence row on PostgreSQL. */
export function namespaceEraseTransactionOptions(db: Adapter): Parameters<Adapter["transaction"]>[1] {
  if (db.rawSql?.dialect === "postgres" && db.capabilities.transactions.configurableIsolation) {
    return { isolationLevel: "read_committed" };
  }
}

export async function withNamespaceWriteFence<T>(
  db: Adapter,
  fence: NamespaceWriteFence | undefined,
  work: (db: Adapter) => Promise<T>,
): Promise<T> {
  if (!fence) return work(db);
  return runNamespaceWriteTransaction(db, fence, work);
}

export async function runNamespaceWriteTransaction<T>(
  db: Adapter,
  fence: NamespaceWriteFence | undefined,
  work: (db: Adapter) => Promise<T>,
  options?: Parameters<Adapter["transaction"]>[1],
): Promise<T> {
  // Under repeatable read a waiting fence update can fail serialization.
  // Retry only while acquiring the fence, with the original generation.
  for (let attempt = 0; ; attempt++) {
    let enteredWrite = false;
    try {
      return await db.transaction(async (transaction) => {
        const tx = transaction as unknown as Adapter;
        await assertNamespaceWriteFence(tx, fence);
        enteredWrite = true;
        return work(tx);
      }, options);
    } catch (error) {
      if (!fence || enteredWrite || attempt === 2 || !isFenceSerializationFailure(error)) throw error;
    }
  }
}

function isFenceSerializationFailure(error: unknown): boolean {
  for (let depth = 0; depth < 4 && typeof error === "object" && error !== null; depth++) {
    const failure = error as { code?: string; cause?: unknown };
    if (failure.code === "40001" || failure.code === "P2034") return true;
    error = failure.cause;
  }
  return false;
}

/** One call's erase of a namespace: its generation and the sequence the erase began at. */
export interface RunningNamespaceErase {
  generation: number;
  startSeq: number;
}

async function readValue(db: Adapter, id: string): Promise<number | undefined> {
  const row = await db.internal.findOne(META_TABLE, [{ field: "id", op: "eq", value: id }]);
  if (!row) return undefined;
  const value = Number(row.next_server_seq);
  return Number.isFinite(value) ? value : 0;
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
  return (await readValue(db, generationId(namespace))) ?? 0;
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
    for (;;) {
      const generation = (await readValue(db, generationId(namespace))) ?? 0;
      // A start row missing (written by no claimant) is replaced by the latest
      // sequence: a later start only re-tombstones, never reads older changes.
      const startSeq = (generation % 2 === 1 ? await readValue(db, startId(namespace, generation)) : undefined) ??
        await latestChangeSeq(db, namespace, prepared);
      const next = generation % 2 === 1 ? generation + 2 : generation + 1;
      // The start goes first, so a claimed generation always has one; the
      // first writer's stays (a racing call claims the same generation).
      if ((await readValue(db, startId(namespace, next))) === undefined) {
        try {
          await db.internal.create(META_TABLE, { id: startId(namespace, next), namespace: null, next_server_seq: startSeq });
        } catch (error) {
          if ((await readValue(db, startId(namespace, next))) === undefined) throw error;
        }
      }
      // Compare-and-set, so each call owns the generation it took.
      let took = false;
      if (generation === 0) {
        try {
          await db.internal.create(META_TABLE, { id: generationId(namespace), namespace: null, next_server_seq: next });
          took = true;
        } catch (error) {
          // Another call took it first.
          if ((await readValue(db, generationId(namespace))) === undefined) throw error;
        }
      } else {
        took = await db.internal.update(META_TABLE, [
          { field: "id", op: "eq", value: generationId(namespace) },
          { field: "next_server_seq", op: "eq", value: generation },
        ], { next_server_seq: next }) > 0;
      }
      if (took) return { generation: next, startSeq: (await readValue(db, startId(namespace, next))) ?? startSeq };
    }
  });
}

/** The last delete change an erase's payload scrub has finished (-1: none). */
export async function namespaceEraseScrubCursor(db: Adapter, namespace: string, scope: string): Promise<number> {
  return (await readValue(db, scrubId(namespace, scope))) ?? -1;
}

export async function saveNamespaceEraseScrubCursor(db: Adapter, namespace: string, scope: string, serverSeq: number): Promise<void> {
  await writeValue(db, scrubId(namespace, scope), serverSeq);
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
    { field: "id", op: "eq", value: generationId(namespace) },
    { field: "next_server_seq", op: "eq", value: erase.generation },
  ], { next_server_seq: erase.generation + 1 }) > 0;
  // The start rows of this erase's generations (kept while a slower call
  // could still be reading one to take the erase over) go once it ends.
  for (let generation = erase.generation; ended && generation > 0; generation -= 2) {
    if (await db.internal.delete(META_TABLE, [{ field: "id", op: "eq", value: startId(namespace, generation) }]) === 0) break;
  }
  return ended;
}

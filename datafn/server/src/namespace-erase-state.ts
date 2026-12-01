/**
 * DATA-98: the durable state of a namespace erase, in reserved rows of
 * `__datafn_meta`. Their `namespace` is NULL, so no lookup of a namespace's
 * sequence row (`namespace = ?`) matches them; the table is never pruned, and
 * no client writes it. Rows (`id`, value in `next_server_seq`):
 *
 * - `erase:<ns>`: the erase generation, odd while an erase runs, even once
 *   it has finished; kept after the erase, like the sequence counter.
 * - `erase:<ns>:start`: the change-log sequence the namespace stood at when
 *   the running erase began. Changes above it are the erase's own (and any
 *   written since), so a retry reads only those.
 * - `erase:<ns>:scrub`: the last delete change whose payload the running
 *   erase has stripped (see scrubDeleteChanges).
 *
 * A clone reads the generation before its first read and after its last and
 * is refused when an erase ran in between (see executeClone): it would hold a
 * tombstoned row with a cursor past the tombstone. With clones refused, a
 * retry can skip the rows an earlier call tombstoned and still reach every
 * replica, so each call makes durable progress.
 */
import type { Adapter } from "@superfunctions/db";
import { ensureInternalTable } from "./execution/internal-tables.js";

const META_TABLE = "__datafn_meta";
const CHANGES_TABLE = "__datafn_changes";

const generationId = (namespace: string) => `erase:${namespace}`;
const startId = (namespace: string) => `erase:${namespace}:start`;
const scrubId = (namespace: string) => `erase:${namespace}:scrub`;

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
export async function namespaceEraseGeneration(db: Adapter, namespace: string): Promise<number> {
  await ensureInternalTable(db, META_TABLE);
  return (await readValue(db, generationId(namespace))) ?? 0;
}

/**
 * Marks an erase of `namespace` as running, before its first tombstone, and
 * returns the sequence its change log stood at when that erase began (an
 * interrupted erase's state is reused).
 */
export async function beginNamespaceErase(db: Adapter, namespace: string): Promise<number> {
  await ensureInternalTable(db, META_TABLE);
  for (;;) {
    const generation = (await readValue(db, generationId(namespace))) ?? 0;
    if (generation % 2 === 1) return (await readValue(db, startId(namespace))) ?? 0;
    await ensureInternalTable(db, CHANGES_TABLE);
    const [latest] = await db.internal.findMany(CHANGES_TABLE, [{ field: "namespace", op: "eq", value: namespace }], {
      orderBy: "-server_seq",
      limit: 1,
    });
    const startSeq = Number(latest?.server_seq ?? 0);
    await writeValue(db, startId(namespace), Number.isFinite(startSeq) ? startSeq : 0);
    await db.internal.delete(META_TABLE, [{ field: "id", op: "eq", value: scrubId(namespace) }]);
    // Compare-and-set, so concurrent calls agree on one running erase.
    if (generation === 0) {
      try {
        await db.internal.create(META_TABLE, { id: generationId(namespace), namespace: null, next_server_seq: 1 });
      } catch (error) {
        // Another call began it: read its state.
        if ((await readValue(db, generationId(namespace))) === undefined) throw error;
      }
    } else {
      await db.internal.update(META_TABLE, [
        { field: "id", op: "eq", value: generationId(namespace) },
        { field: "next_server_seq", op: "eq", value: generation },
      ], { next_server_seq: generation + 1 });
    }
  }
}

/** The last delete change the running erase's payload scrub has finished (-1: none). */
export async function namespaceEraseScrubCursor(db: Adapter, namespace: string): Promise<number> {
  return (await readValue(db, scrubId(namespace))) ?? -1;
}

export async function saveNamespaceEraseScrubCursor(db: Adapter, namespace: string, serverSeq: number): Promise<void> {
  await writeValue(db, scrubId(namespace), serverSeq);
}

/** Marks the running erase of `namespace` finished, once its records and change payloads are gone. */
export async function endNamespaceErase(db: Adapter, namespace: string): Promise<void> {
  const generation = (await readValue(db, generationId(namespace))) ?? 0;
  if (generation % 2 === 1) {
    await db.internal.update(META_TABLE, [
      { field: "id", op: "eq", value: generationId(namespace) },
      { field: "next_server_seq", op: "eq", value: generation },
    ], { next_server_seq: generation + 1 });
  }
  await db.internal.delete(META_TABLE, [{ field: "id", op: "in", value: [startId(namespace), scrubId(namespace)] }]);
}

/**
 * DATA-98: erases everything DataFn stores for one namespace.
 *
 * Every step deletes by predicate, so the erase is idempotent and a call
 * after a partial failure completes it. Public links and grants go first, so
 * an interrupted erase stops serving links before it reaches the records.
 * A grant's permission-directory entry is removed through a durable outbox
 * task written before its row is deleted and applied after: a drainer that
 * writes the entry back concurrently re-reads the row and finds it gone, and
 * a task an interruption leaves behind is applied by the background drainer.
 *
 * Clients learn of the erase through the change log, as they learn of any
 * delete: every erased record and join edge gets a delete change before its
 * row goes, and each grant, membership or hierarchy edge removed from a
 * surviving namespace gets the delete change an unshare records there. Each
 * actor of a surviving namespace that loses access through the erased
 * principals gets one revocation change, planned before and recorded after
 * those rows go (eraseHeldRows). Retained delete changes
 * carry no payload beyond what pull needs (a join edge's endpoints). The
 * namespace's sequence counter is kept, so those changes, and any written
 * after the namespace id is reused, sort after every cursor a client holds.
 */

import {
  endpointList,
  firstEndpoint,
  getJoinStoreKey,
  getRelationJoinTableName,
  relationFkFieldForManyOne,
  relationFkFieldForOneMany,
  resolveEndpointResource,
  resolveJoinStoreResources,
  type DatafnRelationSchema,
  type DatafnSchema,
} from "@datafn/core";
import type { Adapter, RawSqlExecutor, TransactionAdapter } from "@superfunctions/db";
import type { InternalWhereClause } from "@superfunctions/db/types";

import {
  adapterPrincipalStore,
  canonicalizeActorPrincipal,
  resolveEffectivePrincipals,
} from "./execution/auth/principal-resolver.js";
import { DatafnExecutionError } from "./execution/errors.js";
import { NAMESPACE_ERASE_CURSOR_MARKER, NAMESPACE_ERASE_PLAN_MARKER } from "./execution/idempotency-db.js";
import { ensureInternalTable, listNamespacedInternalTables } from "./execution/internal-tables.js";
import { getLegacyPermissionsTable } from "./execution/migration/spv2.js";
import {
  drainNamespacePermissionDirectoryOutbox,
  drainPermissionDirectorySync,
  enqueuePermissionDirectorySync,
  ensurePermissionDirectoryOutbox,
} from "./execution/mutation/permission-directory-outbox.js";
import { ERASE_GRANTS_OPERATION, type DatafnErasedPermissionGrant } from "./execution/mutation/share.js";
import { htreeFkField } from "./execution/relations/foreign-key.js";
import { READ_CHUNK } from "./execution/revisions.js";
import {
  beginNamespaceErase,
  latestChangeSeq,
  type RunningNamespaceErase,
  endNamespaceErase,
  namespaceEraseGeneration,
  namespaceEraseScrubCursor,
  namespaceEraseStorageId,
  NamespaceEraseFenceError,
  type NamespaceEraseOwnedWrite,
  prepareNamespaceEraseFence,
  probeNamespaceEraseFence,
  runNamespaceFenceTransaction,
  saveNamespaceEraseScrubCursor,
  supportsNamespaceEraseFence,
  verifyNamespaceReceiptTransaction,
} from "./namespace-erase-state.js";
import { ACTOR_REVOCATIONS_RESOURCE } from "./execution/sync/pull.js";
import { COMMIT_EVENT_FENCE_TABLE } from "./execution/commit-events.js";
import type { DatafnLogger } from "./logger.js";
import type { DatafnMultiRegionRuntimeConfig } from "./plugins/multi-region.js";
import type { SearchProvider } from "./search-provider.js";

const GLOBAL_PERMISSIONS_TABLE = "__datafn_permissions_global";
/** The public-links plugin's table unless configured otherwise. */
const DEFAULT_PUBLIC_LINK_MODEL = "publicLink";
// getLegacyPermissionsTable interpolates any resource name (`client-notes`).
const LEGACY_PERMISSIONS_PREFIX = "__datafn_permissions_";
const PRINCIPAL_MEMBERSHIPS_TABLE = "__datafn_principal_memberships";
const PRINCIPAL_HIERARCHY_TABLE = "__datafn_principal_hierarchy";
const CHANGES_TABLE = "__datafn_changes";
const OUTBOX_TABLE = "__datafn_permission_directory_outbox";
/** Holds only the namespace's sequence counter, which the erase keeps. */
const SYNC_META_TABLE = "__datafn_meta";
const PAGE_SIZE = 500;
/** The erased namespace's idempotency rows hold its erase plan (see persistPlan). */
const IDEMPOTENCY_TABLE = "__datafn_idempotency";
const REVISIONS_TABLE = "__datafn_revisions";
/**
 * Changes per read when an erase reads change rows: each may hold a record's
 * state, so a page stays under a D1 result limit whatever was written.
 */
const CHANGE_PAGE_SIZE = 20;
const ERASE_PLAN_MARKER = NAMESPACE_ERASE_PLAN_MARKER;
/** Held-row delete changes per plan part (a few hundred bytes each, well below a 64 KiB text column). */
const HELD_CHANGES_PER_PART = 100;
/** Tombstones per change write between cursor saves (an adapter without createMany writes one per statement). */
const TOMBSTONE_BATCH = 50;
/** Marks a tombstone cursor of an erase in the idempotency rows (see readCursor). */
const ERASE_CURSOR_MARKER = NAMESPACE_ERASE_CURSOR_MARKER;
/** Keeps a plan row and a revocation change well below a 64 KiB text column. */
const PLAN_GRANTS_PER_PART = 25;

/** The base tables of the current database or schema, by SQL dialect. */
const LIST_TABLES_SQL: Record<RawSqlExecutor["dialect"], string> = {
  postgres: "SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema = current_schema()",
  mysql: "SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema = DATABASE()",
  sqlite: "SELECT name AS table_name FROM sqlite_master WHERE type = 'table'",
};

/** The fields of a grant pull needs to revoke it. */
const GRANT_PULL_FIELDS = ["resourceType", "resourceNs", "resourceId", "principalId", "level"] as const;
/** The fields of a held row its delete change keeps: what pull needs to revoke it. */
const HELD_CHANGE_FIELDS: Record<string, readonly string[]> = {
  [GLOBAL_PERMISSIONS_TABLE]: ["id", "resourceType", "resourceNs", "resourceId", "principalId", "level"],
  [PRINCIPAL_MEMBERSHIPS_TABLE]: ["id", "actorId", "principalId"],
  [PRINCIPAL_HIERARCHY_TABLE]: ["id", "principalId", "parentPrincipalId"],
};

export interface DatafnNamespaceEraseOptions {
  /**
   * Principals the namespace acts as. Grants, memberships and hierarchy
   * edges these principals hold in other namespaces are removed too.
   * Default: the namespace itself, which is the principal DataFn treats as
   * the namespace's owner (for example `user:alice`).
   */
  principalIds?: readonly string[];
  /**
   * Record a delete change for every erased record and join edge, so devices
   * that still sync the namespace (its own, or grantees') drop their copies.
   * Default `true`. With `false`, nothing of the namespace stays in the
   * change log: use it only when no client can sync the namespace again.
   */
  tombstones?: boolean;
}

export interface DatafnNamespaceEraseResult {
  namespace: string;
  /** Rows removed in this call per model or internal table, including zeros. */
  deleted: Record<string, number>;
  /** Sum of `deleted`. Zero on a call that found nothing left to erase. */
  total: number;
  /** Delete changes recorded in the erased namespace in this call (records and join edges). */
  tombstones: number;
  /**
   * Permission-directory tasks left for their drainer (held by another
   * drainer, waiting to retry, or owned by another region). Each removes its
   * directory entry when it runs; a later call settles the namespace's too.
   */
  pendingDirectoryTasks: number;
  /**
   * Erase plan parts left unrecorded: the held rows or access an earlier call
   * planned to remove are still there (that call was interrupted before it
   * removed them). Non-zero: the erase is incomplete; call again with that
   * call's `principalIds` to finish it.
   */
  pendingPlanParts: number;
}

export type DatafnNamespaceEraseErrorCode =
  | "DATAFN_NAMESPACE_ERASE_INVALID"
  | "DATAFN_NAMESPACE_ERASE_UNSUPPORTED"
  /** Another call took this erase over; retrying completes it. */
  | "DATAFN_NAMESPACE_ERASE_SUPERSEDED";

export class DatafnNamespaceEraseError extends Error {
  readonly code: DatafnNamespaceEraseErrorCode;

  constructor(code: DatafnNamespaceEraseErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "DatafnNamespaceEraseError";
    this.code = code;
  }
}

/**
 * A plugin that stores namespace data of its own (public links) erases it
 * here. Wrap each read or delete of a table that may never have been created
 * in `whenTableExists` with that table's model: only that table's absence
 * counts as empty; every other failure must propagate.
 */
export type DatafnNamespaceEraseHook = (input: {
  /**
   * The namespace-scoped adapter. The hook runs before the erase claims the
   * namespace, so the erase fence does not cover the plugin's own tables: stop
   * the namespace's requests first and run one erase at a time.
   */
  database: Adapter;
  namespace: string;
  /** Runs a read or delete of `model`; a missing `model` table yields `empty`. */
  whenTableExists: <T>(model: string, work: () => Promise<T>, empty: T) => Promise<T>;
}) => Promise<Record<string, number>>;

/** A delete change for the change log of `namespace`. */
export interface NamespaceEraseChange {
  resource: string;
  id: string;
  record: Record<string, unknown> | null;
}

export interface NamespaceEraseInput {
  namespace: string;
  options?: DatafnNamespaceEraseOptions;
  /** The namespace-scoped adapter (row-level namespace wrapper applied). */
  db: Adapter;
  /** The unwrapped adapter, for grants the namespace holds in other namespaces. */
  crossNamespaceDb: Adapter;
  /** The row-level namespace column of `crossNamespaceDb` rows. */
  namespaceColumn: string;
  /** Schema with built-in and plugin-owned resources. */
  schema: DatafnSchema;
  /** When set, every resource is de-indexed, as the mutation path indexes every resource. */
  searchProvider?: SearchProvider;
  searchRegionId?: string;
  /**
   * The plugins' erase hooks, in the plugins' order. With an erase fence,
   * DataFn's own `publicLinks` hooks run after the others, once this call owns the erase.
   */
  pluginHooks: ReadonlyArray<{ run: DatafnNamespaceEraseHook; publicLinks: boolean }>;
  directories: readonly DatafnMultiRegionRuntimeConfig[];
  /**
   * Records delete changes in `namespace`'s change log with fresh sequence
   * numbers: in one transaction of `within`, when given (tables are prepared
   * before it), so none is written once another call took the erase over.
   */
  recordDeletes: (
    namespace: string,
    changes: readonly NamespaceEraseChange[],
    within?: (work: (tx: Adapter) => Promise<void>) => Promise<void>,
  ) => Promise<void>;
  logger?: DatafnLogger;
}

/**
 * `values` in lists of at most READ_CHUNK, so an `IN` filter stays under
 * D1's 100 bound parameters with the namespace and other predicates.
 */
function inChunks<T>(values: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += READ_CHUNK) chunks.push(values.slice(start, start + READ_CHUNK));
  return chunks;
}

/** Code-unit order, the same on every host. */
function compareStrings(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

export function assertErasableNamespace(namespace: unknown): asserts namespace is string {
  if (typeof namespace !== "string" || namespace.trim().length === 0) {
    throw new DatafnNamespaceEraseError(
      "DATAFN_NAMESPACE_ERASE_INVALID",
      "namespace must be a non-empty string",
    );
  }
}

function errorChainMatches(error: unknown, codes: ReadonlySet<unknown>, message: RegExp): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const { code, errno } = current as { code?: unknown; errno?: unknown };
    if (codes.has(code) || codes.has(errno)) return true;
    if (message.test(current instanceof Error ? current.message : String(current))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * True for the error raised for a table that was never created (PostgreSQL,
 * MySQL, SQLite, Prisma), or a model the adapter has no table for (Kysely,
 * Drizzle, Prisma). Such a table holds no rows this adapter can reach.
 */
export function isMissingTableError(error: unknown): boolean {
  return errorChainMatches(
    error,
    new Set<unknown>(["42P01", "P2021", "ER_NO_SUCH_TABLE", 1146]),
    /(?<!of )relation "[^"]+" does not exist|no such table|Table '[^']+' doesn't exist|no table mapping for model|no model mapping for/i,
  );
}

function isMissingColumnError(error: unknown): boolean {
  return errorChainMatches(
    error,
    new Set<unknown>(["42703", "P2022", "ER_BAD_FIELD_ERROR", 1054]),
    /column "[^"]+" (of relation "[^"]+" )?does not exist|no such column|Unknown column/i,
  );
}

/** A read of the one table (or its columns) an erase step works on. */
type TableProbe = { probe: () => Promise<unknown>; columns?: boolean };

/** Probes `model` in `namespace` (all namespaces without one), reading `columns` when given. */
function tableOf(db: Adapter, model: string, namespace?: string, columns?: string[]): TableProbe {
  return {
    probe: () => db.findMany({ model, where: [], limit: 1, ...(namespace === undefined ? {} : { namespace }), ...(columns ? { select: columns } : {}) }),
    columns: columns !== undefined,
  };
}

/**
 * Runs one read or delete of a table that may not exist: `empty` when it
 * fails as a missing table (or, for a probe of columns, a missing column)
 * AND a plain read of that same table fails the same way. A trigger, view or
 * other relation the step touches that is missing fails the step instead.
 */
async function whenTargetExists<T>(target: TableProbe, work: () => Promise<T>, empty: T): Promise<T> {
  const absent = (error: unknown) => isMissingTableError(error) || (target.columns === true && isMissingColumnError(error));
  try {
    return await work();
  } catch (error) {
    if (!absent(error)) throw error;
    try {
      await target.probe();
    } catch (probeError) {
      if (absent(probeError)) return empty;
    }
    throw error;
  }
}

/** `whenTargetExists` for `model` of the namespace-scoped `db`, as plugin hooks receive it. */
export function whenTableExists<T>(db: Adapter, model: string, namespace: string | undefined, work: () => Promise<T>, empty: T): Promise<T> {
  return whenTargetExists(tableOf(db, model, namespace), work, empty);
}

/** One join table per many-many relation endpoint, with the relation that owns it. */
function joinTables(schema: DatafnSchema): Array<{ table: string; relation: DatafnRelationSchema }> {
  const tables = new Map<string, DatafnRelationSchema>();
  for (const relation of schema.relations ?? []) {
    if (relation.type !== "many-many") continue;
    for (const from of endpointList(relation.from)) {
      const table = getRelationJoinTableName(relation, from);
      if (!tables.has(table)) tables.set(table, relation);
    }
  }
  return [...tables].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([table, relation]) => ({ table, relation }));
}

export interface ResourceErasePlan {
  /** Resources in delete order: a row that references another goes first. */
  order: string[];
  /** References to clear in the namespace's rows first, so reference cycles can be deleted. */
  detach: Array<{ resource: string; field: string }>;
  /** Self-references that can be neither cleared nor deleted in bulk: delete leaves first. */
  leavesFirst: Array<{ resource: string; field: string }>;
  /** Database cascades: deleting a `parent` row deletes the `resource` rows whose `field` holds its id. */
  cascades: Array<{ resource: string; field: string; parent: string }>;
}

interface ResourceReference {
  field: string;
  /** A database foreign key that rejects deleting a referenced row (restrict, no action). */
  blocking: boolean;
  /** The column accepts null, so the reference can be cleared. */
  clearable: boolean;
}

/**
 * The foreign key drizzle-codegen emits for a relation: only with database
 * integrity and a single target resource; `cascade` removes the referencing
 * rows instead of rejecting the delete. Anything else holds no constraint.
 */
function relationConstraint(
  schema: DatafnSchema,
  relation: DatafnRelationSchema,
  targetSide: "from" | "to",
  targets: readonly string[],
): "blocking" | "cascade" | null {
  if ((relation.integrity ?? schema.relationIntegrity ?? "application") !== "database") return null;
  if (targets.length !== 1) return null;
  const policy = typeof relation.onDelete === "string" ? relation.onDelete : relation.onDelete?.[targetSide];
  return policy === "cascade" ? "cascade" : "blocking";
}

/**
 * Orders resources so every row that may reference another resource's row
 * (a many-one `from`, a one-many or htree `to`) is deleted before the row it
 * references. Foreign keys drizzle-codegen emits (database integrity) are
 * constraints; application-only and cascading references only order. A
 * cycle is broken by dropping its non-blocking references, then by clearing
 * its nullable blocking ones; a cycle of non-null blocking keys cannot hold
 * rows and keeps schema order. A blocking self-reference is cleared, or its
 * rows are deleted leaves first when its column is non-null.
 */
export function planResourceErase(schema: DatafnSchema): ResourceErasePlan {
  const names = schema.resources.map((resource) => resource.name);
  const known = new Set(names);
  const clearable = (resource: string, field: string) => {
    const definition = schema.resources.find((entry) => entry.name === resource)?.fields
      ?.find((entry) => entry.name === field);
    return !(definition?.required === true && definition.nullable !== true);
  };
  const references = new Map<string, Map<string, ResourceReference[]>>(names.map((name) => [name, new Map()]));
  const detach: ResourceErasePlan["detach"] = [];
  const leavesFirst: ResourceErasePlan["leavesFirst"] = [];
  const cascades: ResourceErasePlan["cascades"] = [];
  for (const relation of schema.relations ?? []) {
    let children: string[];
    let parents: string[];
    let field: string;
    let targetSide: "from" | "to";
    if (relation.type === "many-one") {
      [children, parents, field, targetSide] = [endpointList(relation.from), endpointList(relation.to), relationFkFieldForManyOne(relation), "to"];
    } else if (relation.type === "one-many") {
      [children, parents, field, targetSide] = [endpointList(relation.to), endpointList(relation.from), relationFkFieldForOneMany(relation), "from"];
    } else if (relation.type === "htree") {
      [children, parents, field, targetSide] = [endpointList(relation.to), endpointList(relation.from), htreeFkField(relation), "from"];
    } else {
      continue;
    }
    const constraint = relationConstraint(schema, relation, targetSide, parents);
    for (const child of children) {
      for (const parent of parents) {
        if (!known.has(child) || !known.has(parent)) continue;
        if (constraint === "cascade") cascades.push({ resource: child, field, parent });
        if (child === parent) {
          if (constraint !== "blocking") continue;
          const target = clearable(child, field) ? detach : leavesFirst;
          if (!target.some((entry) => entry.resource === child && entry.field === field)) target.push({ resource: child, field });
          continue;
        }
        const list = references.get(child)!.get(parent) ?? [];
        list.push({ field, blocking: constraint === "blocking", clearable: clearable(child, field) });
        references.get(child)!.set(parent, list);
      }
    }
  }

  const order: string[] = [];
  const remaining = new Set(names);
  const referenced = (name: string) =>
    [...remaining].some((other) => references.get(other)!.has(name));
  const reaches = (from: string, target: string) => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === target) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const parent of references.get(current)!.keys()) if (remaining.has(parent)) stack.push(parent);
    }
    return false;
  };
  /** Drops the references `drop` selects from every edge that closes a cycle. */
  const breakCycles = (drop: (reference: ResourceReference) => boolean, onDrop: (child: string, reference: ResourceReference) => void) => {
    let broken = false;
    for (const child of remaining) {
      for (const [parent, list] of [...references.get(child)!]) {
        if (!remaining.has(parent) || !reaches(parent, child)) continue;
        const kept = list.filter((reference) => !drop(reference));
        if (kept.length === list.length) continue;
        for (const reference of list) if (drop(reference)) onDrop(child, reference);
        if (kept.length === 0) references.get(child)!.delete(parent);
        else references.get(child)!.set(parent, kept);
        broken = true;
      }
    }
    return broken;
  };
  while (remaining.size > 0) {
    let next = [...remaining].find((name) => !referenced(name));
    if (next === undefined) {
      if (breakCycles((reference) => !reference.blocking, () => {})) continue;
      if (breakCycles((reference) => reference.clearable, (child, reference) => {
        if (!detach.some((entry) => entry.resource === child && entry.field === reference.field)) {
          detach.push({ resource: child, field: reference.field });
        }
      })) continue;
      next = [...remaining][0];
    }
    order.push(next);
    remaining.delete(next);
  }
  return { order, detach, leavesFirst, cascades };
}

/**
 * Actor IDs whose canonical principal (canonicalizeActorPrincipal) is one of
 * `principals`: actor `alice` and actor `user:alice` for `user:alice`; for
 * `user:idp:alice` only that actor, never the distinct actor `idp:alice`; for
 * a bare `alice` none (actor `alice` is the principal `user:alice`).
 */
export function actorIdsFor(principals: readonly string[]): string[] {
  const wanted = new Set(principals);
  const candidates = principals.flatMap((principal) =>
    principal.startsWith("user:") ? [principal, principal.slice("user:".length)] : [principal]);
  return [...new Set(candidates)].filter((actor) =>
    actor.length > 0 && wanted.has(canonicalizeActorPrincipal(actor)));
}

function grantIdentity(row: Record<string, unknown>): DatafnErasedPermissionGrant | null {
  if (typeof row.id !== "string") return null;
  return {
    id: row.id,
    resourceType: String(row.resourceType ?? ""),
    resourceNs: String(row.resourceNs ?? ""),
    resourceId: typeof row.resourceId === "string" ? row.resourceId : null,
    principalId: String(row.principalId ?? ""),
  };
}

/** Quotes any table or column name, doubling the dialect's quote character. */
function quoteIdentifier(raw: RawSqlExecutor, identifier: string): string {
  const quote = raw.dialect === "mysql" ? "`" : '"';
  return `${quote}${identifier.split(quote).join(quote + quote)}${quote}`;
}

/**
 * Runs writes of `db` while this call owns the erase. With a transactional
 * erase fence they share a transaction that holds the fence on this call's
 * generation: another call can take the erase over only before (these writes
 * then fail as superseded) or after them. Every update and delete after the
 * claim goes through it, one statement at a time. Without the fence it runs
 * `work` on `db` itself. Use only the given adapter in `work`: a transaction
 * the database rolled back as a deadlock runs it again, unless `replayable`
 * is false.
 */
type OwnedWrite = NamespaceEraseOwnedWrite;

function supersededError(message = "another call took this erase over; retry to complete it"): DatafnNamespaceEraseError {
  return new DatafnNamespaceEraseError("DATAFN_NAMESPACE_ERASE_SUPERSEDED", message);
}

/**
 * `db` with its `deleteMany` and every `internal` row write run through
 * `owned`, for DataFn's own code that takes an adapter: permission-directory
 * tasks and the public-links delete.
 */
function ownedAdapter(db: Adapter, owned: OwnedWrite): Adapter {
  const { internal } = db;
  return {
    ...db,
    deleteMany: (params) => owned(db, (tx) => tx.deleteMany(params)),
    internal: {
      ensureTable: (...args) => internal.ensureTable(...args),
      findOne: (...args) => internal.findOne(...args),
      findMany: (...args) => internal.findMany(...args),
      create: (...args) => owned(db, (tx) => tx.internal.create(...args)),
      ...(internal.createMany && { createMany: (...args) => owned(db, (tx) => tx.internal.createMany!(...args)) }),
      update: (...args) => owned(db, (tx) => tx.internal.update(...args)),
      delete: (...args) => owned(db, (tx) => tx.internal.delete(...args)),
    },
  };
}

/** Deletes the rows of `table` whose `column` is one of `values`, through raw SQL. */
async function rawDelete(
  db: Adapter,
  owned: OwnedWrite,
  table: string,
  column: string,
  values: readonly string[],
): Promise<number> {
  if (values.length === 0) return 0;
  const reader = db.rawSql!;
  return whenTargetExists({ probe: () => reader.query(`SELECT 1 FROM ${quoteIdentifier(reader, table)} LIMIT 1`) }, async () => {
    let removed = 0;
    for (const chunk of inChunks(values)) {
      removed += await owned(db, async (tx) => {
        const raw = tx.rawSql!;
        const where = `${quoteIdentifier(raw, column)} IN (${chunk.map(() => "?").join(", ")})`;
        const [row] = await raw.query(`SELECT count(*) AS n FROM ${quoteIdentifier(raw, table)} WHERE ${where}`, chunk);
        await raw.execute(`DELETE FROM ${quoteIdentifier(raw, table)} WHERE ${where}`, chunk);
        return Number(row?.n ?? 0);
      });
    }
    return removed;
  }, 0);
}

/** An installed legacy grant table, with its physical holder and namespace columns. */
interface InstalledLegacyTable {
  table: string;
  userColumn: string;
  namespaceColumn: string;
}

/** The columns of `table`, as the database lists them. */
async function tableColumns(raw: RawSqlExecutor, table: string): Promise<Set<string>> {
  const rows = raw.dialect === "sqlite"
    ? await raw.query(`PRAGMA table_info(${quoteIdentifier(raw, table)})`)
    : await raw.query(raw.dialect === "postgres"
      ? "SELECT column_name AS column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?"
      : "SELECT column_name AS column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?", [table]);
  return new Set(rows.map((row) => String(row.name ?? row.column_name ?? row.COLUMN_NAME ?? "")));
}

/** The first of `candidates` that `columns` holds, logical (camelCase) or physical (snake_case). */
function physicalColumnOf(columns: ReadonlySet<string>, logical: string): string | undefined {
  const physical = logical.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return [logical, physical].find((column) => columns.has(column));
}

/**
 * Legacy per-resource grant tables: those of every schema resource, shareable
 * or not, through the adapter, and every installed `__datafn_permissions_*`
 * table the database lists (a resource may have left the schema) through raw
 * SQL with the columns the table has (`userId` or `user_id`). The canonical
 * `__datafn_permissions_global`, schema resources and join tables whose names
 * share the prefix are never legacy grant tables.
 */
async function legacyPermissionTables(
  input: NamespaceEraseInput,
): Promise<{ adapter: string[]; raw: InstalledLegacyTable[] }> {
  const schemaTables = new Set([
    ...input.schema.resources.map((resource) => resource.name),
    ...joinTables(input.schema).map(({ table }) => table),
    ...(input.schema.relations ?? []).filter((relation) => relation.type === "many-many")
      .map((relation) => getRelationJoinTableName(relation)),
  ]);
  const isLegacy = (table: string) => table.startsWith(LEGACY_PERMISSIONS_PREFIX) &&
    table !== GLOBAL_PERMISSIONS_TABLE && !schemaTables.has(table);
  const fromSchema = [...new Set(input.schema.resources.map((resource) => getLegacyPermissionsTable(resource.name)))]
    .filter(isLegacy);
  const raw = input.crossNamespaceDb.rawSql;
  if (!raw) return { adapter: fromSchema, raw: [] };
  const installedNames = (await raw.query(LIST_TABLES_SQL[raw.dialect]))
    .map((row) => String(row.table_name ?? row.TABLE_NAME ?? ""))
    .filter(isLegacy)
    .sort(compareStrings);
  const installed: InstalledLegacyTable[] = [];
  for (const table of installedNames) {
    const columns = await tableColumns(raw, table);
    const userColumn = physicalColumnOf(columns, "userId");
    const namespaceColumn = physicalColumnOf(columns, input.namespaceColumn);
    if (!userColumn || !namespaceColumn) {
      throw new DatafnNamespaceEraseError(
        "DATAFN_NAMESPACE_ERASE_UNSUPPORTED",
        `legacy grant table "${table}" has no ${userColumn ? "namespace" : "userId or user_id"} column`,
      );
    }
    installed.push({ table, userColumn, namespaceColumn });
  }
  return {
    adapter: fromSchema.filter((table) => !installedNames.includes(table)),
    raw: installed,
  };
}

export async function eraseDatafnNamespace(
  input: NamespaceEraseInput,
): Promise<DatafnNamespaceEraseResult> {
  assertErasableNamespace(input.namespace);
  const { namespace, db, crossNamespaceDb, schema } = input;
  // Read before this call waits for any lock: an erase that finishes meanwhile
  // changes it, and rows written after that one stay.
  const found = supportsNamespaceEraseFence(db) ? await namespaceEraseGeneration(db, namespace) : undefined;
  await probeNamespaceEraseFence(db);
  // Refuses an unsupported legacy grant table before anything is erased.
  const legacy = await legacyPermissionTables(input);
  const plan = planResourceErase(schema);
  // Resource names are arbitrary strings (`__proto__`, `constructor`).
  const counts = new Map<string, number>();
  const add = (key: string, count: number) => {
    counts.set(key, (counts.get(key) ?? 0) + count);
  };

  // What DataFn can refuse the erase for is checked before the first plugin
  // hook, so a refused erase leaves the plugins' rows too.
  const fenced = supportsNamespaceEraseFence(db);
  if (fenced) await prepareNamespaceEraseFence(db, namespace);
  const internalTables = listNamespacedInternalTables()
    // The commit-event fence is a per-namespace lock row with no data, like the sequence counter.
    .filter((table) => table !== SYNC_META_TABLE && table !== OUTBOX_TABLE && table !== COMMIT_EVENT_FENCE_TABLE);
  for (const table of [OUTBOX_TABLE, ...fenced ? internalTables : [CHANGES_TABLE, IDEMPOTENCY_TABLE, REVISIONS_TABLE]]) await ensureInternalTable(db, table);
  if (fenced) await verifyReplayTables(db);
  const refuseCycles = async (target: Pick<NamespaceEraseInput, "db" | "crossNamespaceDb">) =>
    refuseUndeletableCycles({ ...input, ...target }, plan, await latestChangeSeq(target.db, namespace, true));
  const inFence = <T>(work: (tx: Adapter) => Promise<T>) =>
    runNamespaceFenceTransaction(db, namespace, async (tx, generation) => {
      if (generation !== found) {
        throw supersededError(`another erase has claimed this namespace${generation % 2 === 0 ? " and finished" : ""}; repeat the call to complete this one`);
      }
      await refuseCycles({ db: tx, crossNamespaceDb: tx });
      return work(tx);
    }, undefined, true);
  await (fenced ? inFence(async () => {}) : refuseCycles(input));

  // 1. Plugin-owned storage. Hooks run before the claim, so no plugin code
  // runs under the fence.
  const erasedByHooks = new Set<string>();
  const runHooks = async (hooks: NamespaceEraseInput["pluginHooks"], database: Adapter, owns?: () => Promise<void>) => {
    for (const { run } of hooks) {
      const removed = await run({
        database,
        namespace,
        whenTableExists: async (model, work, empty) => {
          const result = await whenTableExists(db, model, namespace, work, empty);
          await owns?.();
          return result;
        },
      });
      for (const [key, count] of Object.entries(removed)) {
        erasedByHooks.add(key);
        add(key, count);
      }
    }
  };
  await runHooks(input.pluginHooks.filter(({ publicLinks }) => !fenced || !publicLinks), db);

  // Claim the odd generation before any deletion of DataFn's own. The claim
  // waits for earlier writers, and later writers refuse that generation until
  // the erase completes. So a refusal every retry would repeat rolls the claim
  // back: no writer can add a cycle after its check. An erase that claimed the
  // namespace while the hooks ran stands: rows written after it finished stay.
  let erase: RunningNamespaceErase | undefined = fenced
    ? await inFence((tx) => beginNamespaceErase(tx, namespace, true))
    : undefined;
  const claimed = erase?.generation;
  const owned: OwnedWrite = (target, work, options, replayable = true) => claimed === undefined
    ? work(target)
    : runNamespaceFenceTransaction(target, namespace, async (tx, generation) => {
      if (generation !== claimed) throw supersededError();
      return work(tx);
    }, options, replayable);
  const principals = [
    ...new Set(
      (input.options?.principalIds ?? [namespace])
        .filter((principal): principal is string =>
          typeof principal === "string" && principal.trim().length > 0),
    ),
  ];
  const actors = actorIdsFor(principals);
  const writeTombstones = input.options?.tombstones !== false;
  let tombstones = 0;
  const unsettled = { tasks: 0 };
  const ownedDb = claimed === undefined ? db : ownedAdapter(db, owned);

  // Public links stop resolving here. The link ids read, whose directory
  // entries go before the rows, were there before any call that took the erase over.
  if (fenced) await runHooks(input.pluginHooks.filter(({ publicLinks }) => publicLinks), ownedDb, async () => {
    if (await namespaceEraseGeneration(db, namespace, true) !== claimed) throw supersededError();
  });
  // A server without the public-links plugin still erases the default
  // public-link table another server's plugin writes: resolving a token reads
  // its row, so a stale directory entry alone serves nothing.
  if (!erasedByHooks.has(DEFAULT_PUBLIC_LINK_MODEL) && !schema.resources.some((resource) => resource.name === DEFAULT_PUBLIC_LINK_MODEL)) {
    add(DEFAULT_PUBLIC_LINK_MODEL, await whenTableExists(db, DEFAULT_PUBLIC_LINK_MODEL, namespace,
      () => owned(db, (tx) => tx.deleteMany({ model: DEFAULT_PUBLIC_LINK_MODEL, where: [], namespace })), 0));
  }

  // 2. Grants the namespace issued, and its sharing edges. The namespace's own
  // records are tombstoned below, which revokes them for every grantee.
  const issued = input.directories.length === 0
    ? []
    : await whenTableExists(
      db,
      GLOBAL_PERMISSIONS_TABLE,
      namespace,
      () => db.findMany<Record<string, unknown>>({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace }),
      [],
    );
  add(GLOBAL_PERMISSIONS_TABLE, await withDirectoryCleanup(input, ownedDb, namespace, issued, unsettled, () =>
    whenTableExists(db, GLOBAL_PERMISSIONS_TABLE, namespace,
      () => owned(db, (tx) => tx.deleteMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace })), 0)));
  for (const table of [...legacy.adapter, PRINCIPAL_MEMBERSHIPS_TABLE, PRINCIPAL_HIERARCHY_TABLE]) {
    add(table, await whenTableExists(db, table, namespace,
      () => owned(db, (tx) => tx.deleteMany({ model: table, where: [], namespace })), 0));
  }
  for (const { table, namespaceColumn } of legacy.raw) {
    add(table, await rawDelete(crossNamespaceDb, owned, table, namespaceColumn, [namespace]));
  }

  // 3. Settle the namespace's other permission-directory work. Tasks another
  // drainer holds stay, so a drainer whose directory write lands after this
  // erase keeps its retry. Without a directory nothing can apply them. A
  // task left claimed by a call another one took over is due again soon.
  for (const directory of input.directories) {
    await drainNamespacePermissionDirectoryOutbox(ownedDb, namespace, directory, input.logger);
  }
  if (input.directories.length === 0) {
    add(OUTBOX_TABLE, await owned(db, (tx) => tx.internal.delete(OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: namespace }])));
  }

  // 4. Grants, memberships and edges the namespace's principals hold in
  // other namespaces, and a revocation for each actor that loses access
  // through them (see eraseHeldRows).
  if (principals.length > 0) {
    // Legacy (V1) grants go first: a dual-read pull that read the revocations
    // below while one was left would still find access through it.
    // A colon-free principal (`acme`) has no actor: `in ()` is not SQL.
    for (const table of legacy.adapter) {
      for (const chunk of inChunks(actors)) {
        add(table, await whenTableExists(crossNamespaceDb, table, undefined, () => owned(crossNamespaceDb, (tx) => tx.deleteMany({
          model: table,
          where: [{ field: "userId", operator: "in", value: chunk }],
        })), 0));
      }
    }
    for (const { table, userColumn } of legacy.raw) {
      add(table, await rawDelete(crossNamespaceDb, owned, table, userColumn, actors));
    }
    await eraseHeldRows(input, principals, actors, unsettled, add, owned, ownedDb);
  }
  const pendingDirectoryTasks = unsettled.tasks + (input.directories.length === 0
    ? 0
    : (await db.internal.findMany(OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: namespace }])).length);

  // 5. Every row of the namespace gets its delete change before any row is
  // deleted, so a cascading key cannot remove a row unreported. Each table is
  // read in key order from a cursor saved after every page, so a retry
  // continues where the last call stopped; rows written behind a cursor are
  // found by their changes (catchUp). Clones of the namespace are refused
  // from before the first tombstone until the erase has finished (see
  // namespace-erase-state.ts).
  erase ??= await beginNamespaceErase(db, namespace);
  const generation = erase.generation;
  // Rows are tombstoned and deleted only while this call still owns the
  // erase: `owned` holds the erase fence through each write, and an adapter
  // without it has only this check before the write. Each destructive
  // statement is also bounded by the change-log fence below, so a call
  // another one took over cannot remove what was written after it (see
  // namespace-erase-state.ts).
  const assertEraseOwner = async () => {
    if (await namespaceEraseGeneration(db, namespace, true) !== generation) {
      throw supersededError();
    }
  };
  const joins = joinTables(schema).map(({ table, relation }) => joinTableOf(input, table, relation));
  const tables = [...joins, ...plan.order.map((resource) => resourceTableOf(input, resource))];
  // Plan parts left unrecorded (see replayPlan), on a call without principals too.
  const pendingPlanParts = (await db.internal.findMany(IDEMPOTENCY_TABLE, planWhere(namespace))).length;
  const mark = await latestChangeSeq(db, namespace);
  const cursors = new Map<string, EraseCursor | undefined>();
  // Without tombstones the pass still de-indexes every row before any delete.
  for (const table of tables) {
    if (writeTombstones || table.deindex) {
      tombstones += await tombstoneTable(input, erase, mark, table, cursors, writeTombstones, assertEraseOwner, owned);
    }
  }
  // The fence: a row with a change above it was written after the
  // tombstones and stays, and so do the changes above it.
  const fence = await latestChangeSeq(db, namespace);
  const fencedAt = new Date().toISOString();
  if (writeTombstones) {
    for (const table of tables) tombstones += await catchUp(input, erase, mark, fence, table, cursors.get(table.key), assertEraseOwner, owned);
  }
  for (const join of joins) add(join.name, await deleteJoinRows(input, join, fence, assertEraseOwner, owned));
  await refuseUndeletableCycles(input, plan, fence);
  for (const { resource, field } of plan.detach) {
    await forEachFencedChunk(input, resource, fence, [], { rows: 0 }, async (rows) => {
      await assertEraseOwner();
      await whenTargetExists(tableOf(db, resource, namespace, [field]), () => owned(db, (tx) => tx.updateMany({
        model: resource,
        where: [{ field: "id", operator: "in", value: rows.map((row) => row.id) }],
        data: { [field]: null },
        namespace,
      })), 0);
    });
  }
  for (const resource of plan.order) {
    add(resource, await deleteResourceRows(input, resource, plan, fence, add, assertEraseOwner, owned));
  }
  // A row a database cascade removed went without its revisions: drop each
  // live revision whose row is gone (kept rows keep theirs). A resource the
  // schema no longer has keeps no rows here, so all its revisions go.
  for (let after = ""; ;) {
    const page = await db.internal.findMany(REVISIONS_TABLE, [
      { field: "namespace", op: "eq", value: namespace },
      { field: "deleted", op: "eq", value: 0 },
      { field: "id", op: "gt", value: after },
    ], { orderBy: "id", limit: READ_CHUNK });
    for (const resource of new Set(page.map((row) => String(row.resource)))) {
      const ids = page.filter((row) => row.resource === resource).map((row) => String(row.record_id));
      const rows = !plan.order.includes(resource) ? [] : await whenTargetExists(tableOf(db, resource, namespace, ["id"]), () =>
        db.findMany<{ id: string }>({ model: resource, where: [{ field: "id", operator: "in", value: ids }], namespace, select: ["id"] }), []);
      const live = new Set(rows.map((row) => row.id));
      const gone = ids.filter((id) => !live.has(id));
      if (gone.length === 0) continue;
      await assertEraseOwner();
      add(REVISIONS_TABLE, await owned(db, (tx) => tx.internal.delete(REVISIONS_TABLE, [
        { field: "namespace", op: "eq", value: namespace },
        { field: "resource", op: "eq", value: resource },
        { field: "record_id", op: "in", value: gone },
      ])));
    }
    if (page.length < READ_CHUNK) break;
    after = String(page[page.length - 1]!.id);
  }

  // 6. Change log (payload rows go; delete changes stay, payload-free, as the
  // clients' tombstones unless tombstones are off), revisions, idempotency and
  // seed rows. The sequence counter (__datafn_meta, or the atomic store's key)
  // stays: a reused namespace id continues above every cursor ever issued.
  for (const table of internalTables) {
    await ensureInternalTable(db, table);
    await assertEraseOwner();
    if (table === IDEMPOTENCY_TABLE) {
      // A plan part still here is another call's, whose held rows may not be
      // deleted yet: dated past the fence, it stays for that call (or a later
      // one) to record. The tombstone cursors are the erase's own, not the
      // namespace's data.
      await owned(db, (tx) => tx.internal.update(table, planWhere(namespace), {
        created_at: new Date(Math.max(Date.now(), Date.parse(fencedAt) + 1)).toISOString(),
      }));
      await owned(db, (tx) => tx.internal.delete(table, [
        { field: "namespace", op: "eq", value: namespace },
        { field: "mutation_id", op: "eq", value: ERASE_CURSOR_MARKER },
      ]));
      await assertEraseOwner();
    }
    // What was written after the fence stays: its changes, the replay rows of
    // its mutations, and the revisions of records it kept (the others went
    // with their rows, so only deleted records' revisions are left here).
    add(table, await owned(db, (tx) => tx.internal.delete(table, [
      { field: "namespace", op: "eq", value: namespace },
      ...(table === CHANGES_TABLE
        ? [
          { field: "server_seq", op: "lte" as const, value: fence },
          ...(writeTombstones ? [{ field: "op", op: "ne" as const, value: "delete" }] : []),
        ]
        : table === REVISIONS_TABLE
          ? [{ field: "deleted", op: "eq" as const, value: 1 }]
          : [{ field: "created_at", op: "lte" as const, value: fencedAt }]),
    ])));
    if (table === CHANGES_TABLE && writeTombstones) await scrubDeleteChanges(input, fence, owned);
  }
  const completedErase = erase;
  const ended = fenced
    ? await runNamespaceFenceTransaction(db, namespace, (tx) => endNamespaceErase(tx, namespace, completedErase), undefined, true)
    : await endNamespaceErase(db, namespace, completedErase);
  if (!ended) {
    throw supersededError();
  }

  const deleted: Record<string, number> = Object.create(null);
  let total = 0;
  for (const [key, count] of counts) {
    deleted[key] = count;
    total += count;
  }
  return { namespace, deleted, total, tombstones, pendingDirectoryTasks, pendingPlanParts };
}

/**
 * Runs `deleteRows` between writing and applying a durable outbox task per
 * directory that removes the entries of `grants` (rows of `grantNamespace`)
 * once their rows are gone. The task is leased while this call runs; if the
 * process dies, or another call takes the erase over (`ownedDb` then writes
 * nothing), the lease expires and the background drainer applies it.
 */
async function withDirectoryCleanup<T>(
  input: NamespaceEraseInput,
  ownedDb: Adapter,
  grantNamespace: string,
  grants: readonly Record<string, unknown>[],
  unsettled: { tasks: number },
  deleteRows: () => Promise<T>,
): Promise<T> {
  const identities = grants.map(grantIdentity).filter((grant) => grant !== null);
  const tasks: Array<{ id: string; directory: DatafnMultiRegionRuntimeConfig }> = [];
  let failure: { error: unknown } | undefined;
  let result: T | undefined;
  try {
    if (identities.length > 0 && input.directories.length > 0) {
      await ensurePermissionDirectoryOutbox(ownedDb);
      for (const directory of input.directories) {
        for (let start = 0; start < identities.length; start += PAGE_SIZE) {
          const id = await enqueuePermissionDirectorySync(ownedDb, {
            operation: ERASE_GRANTS_OPERATION,
            resource: GLOBAL_PERMISSIONS_TABLE,
            erasedGrants: identities.slice(start, start + PAGE_SIZE),
          }, grantNamespace, directory.regionId, { pending: true });
          tasks.push({ id, directory });
        }
      }
    }
    result = await deleteRows();
  } catch (error) {
    failure = { error };
  }
  // Every task is settled (its lease released) even when one fails; the
  // first failure is rethrown.
  for (const task of tasks) {
    try {
      const settled = await drainPermissionDirectorySync(ownedDb, task.id, task.directory, input.logger);
      // A task of the erased namespace is counted with its outbox below.
      if (!settled && grantNamespace !== input.namespace) unsettled.tasks += 1;
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  return result as T;
}

/** The delete change of a held row in a surviving namespace, kept in the plan. */
interface HeldChangePart {
  namespace: string;
  changes: NamespaceEraseChange[];
}

/** What a namespace erase takes from one actor of a surviving namespace. */
interface PlannedRevocation {
  namespace: string;
  actorId: string;
  /** Active grants of `namespace` whose principal the actor held before and not after. */
  lostGrants: Record<string, unknown>[];
}

/**
 * Per surviving namespace, the actors whose effective principals (the
 * resolver sync pull and access checks use) include an erased principal,
 * and the active grants each loses: those of principals it holds now and
 * would not hold without the erased principals' memberships and edges. The
 * erased actors also lose their own principal's grants. Read-only.
 */
async function planRevocations(
  input: NamespaceEraseInput,
  principals: readonly string[],
  actors: readonly string[],
  namespaces: readonly string[],
): Promise<PlannedRevocation[]> {
  const { db } = input;
  const erased = new Set(principals);
  const erasedActors = new Set(actors);
  const read = <T>(model: string, namespace: string, work: () => Promise<T>, empty: T) =>
    whenTableExists(db, model, namespace, work, empty);
  const live = adapterPrincipalStore(db, { read });
  const remaining = adapterPrincipalStore(db, {
    read,
    keepMembership: (actorId, principalId) => !erasedActors.has(actorId) && !erased.has(principalId),
    keepEdge: (edge) => !erased.has(edge.principalId) && !erased.has(edge.parentPrincipalId),
  });
  const planned: PlannedRevocation[] = [];
  for (const namespace of namespaces) {
    // Principals at or below an erased one (any edge: the resolver decides
    // which count), and the actors that are members of one.
    const below = new Set(principals);
    for (let frontier = [...principals]; frontier.length > 0;) {
      const edges: Record<string, unknown>[] = [];
      for (const chunk of inChunks(frontier)) {
        for (const edge of await read(PRINCIPAL_HIERARCHY_TABLE, namespace, () => db.findMany<Record<string, unknown>>({
          model: PRINCIPAL_HIERARCHY_TABLE,
          where: [{ field: "parentPrincipalId", operator: "in", value: chunk }],
          namespace,
        }), [])) edges.push(edge);
      }
      frontier = [...new Set(edges.map((edge) => edge.principalId)
        .filter((child): child is string => typeof child === "string" && !below.has(child)))];
      for (const child of frontier) below.add(child);
    }
    const members: Record<string, unknown>[] = [];
    for (const chunk of inChunks([...below])) {
      for (const member of await read(PRINCIPAL_MEMBERSHIPS_TABLE, namespace, () => db.findMany<Record<string, unknown>>({
        model: PRINCIPAL_MEMBERSHIPS_TABLE,
        where: [{ field: "principalId", operator: "in", value: chunk }],
        namespace,
      }), [])) members.push(member);
    }
    const candidates = new Set([...actors, ...members.map((row) => row.actorId)
      .filter((actorId): actorId is string => typeof actorId === "string")]);
    const grantsOf = new Map<string, Promise<Record<string, unknown>[]>>();
    for (const actorId of [...candidates].sort(compareStrings)) {
      let before: string[];
      let after: Set<string>;
      try {
        before = (await resolveEffectivePrincipals({ namespace, actorId, store: live })).effectivePrincipals;
        after = new Set((await resolveEffectivePrincipals({ namespace, actorId, store: remaining })).effectivePrincipals);
      } catch (error) {
        // A hierarchy cycle or overflow: this actor's pulls and access checks
        // fail the same way, so it reads nothing there to revoke.
        if (error instanceof DatafnExecutionError && error.code === "DFQL_INVALID") continue;
        throw error;
      }
      const lost = before.filter((principal) => !after.has(principal) || erased.has(principal));
      const lostGrants: Record<string, unknown>[] = [];
      for (const principal of lost) {
        if (!grantsOf.has(principal)) {
          grantsOf.set(principal, read(GLOBAL_PERMISSIONS_TABLE, namespace, () => db.findMany<Record<string, unknown>>({
            model: GLOBAL_PERMISSIONS_TABLE,
            where: [{ field: "principalId", operator: "eq", value: principal }],
            namespace,
          }), []).then((rows) => rows
            .filter((row) => row.revokedAt === undefined || row.revokedAt === null)
            .map((row) => Object.fromEntries(GRANT_PULL_FIELDS
              .filter((key) => row[key] !== undefined)
              .map((key) => [key, row[key]])))));
        }
        lostGrants.push(...await grantsOf.get(principal)!);
      }
      if (lostGrants.length > 0) planned.push({ namespace, actorId, lostGrants });
    }
  }
  return planned;
}

/** The erase plan rows of `namespace`: what the held rows' removal takes from whom. */
function planWhere(namespace: string): InternalWhereClause[] {
  return [
    { field: "namespace", op: "eq", value: namespace },
    { field: "mutation_id", op: "eq", value: ERASE_PLAN_MARKER },
  ];
}

/**
 * Appends `planned` to the erase plan kept in the erased namespace's
 * idempotency rows (the replay record of its erase), one row per part of at
 * most PLAN_GRANTS_PER_PART grants: each row stands alone, and a call
 * interrupted while writing them deleted nothing yet. `client_id` stays
 * NULL, so no client's idempotency lookup matches them.
 */
async function persistPlan(
  input: NamespaceEraseInput,
  planned: readonly PlannedRevocation[],
  held: readonly HeldChangePart[],
  owned: OwnedWrite,
): Promise<void> {
  await ensureInternalTable(input.db, IDEMPOTENCY_TABLE);
  const call = globalThis.crypto.randomUUID();
  const parts: Array<PlannedRevocation | HeldChangePart> = [...held];
  for (const entry of planned) {
    for (let start = 0; start < entry.lostGrants.length; start += PLAN_GRANTS_PER_PART) {
      parts.push({ ...entry, lostGrants: entry.lostGrants.slice(start, start + PLAN_GRANTS_PER_PART) });
    }
  }
  for (const [index, part] of parts.entries()) {
    await owned(input.db, (tx) => tx.internal.create(IDEMPOTENCY_TABLE, {
      id: `${ERASE_PLAN_MARKER}:${input.namespace}:${call}:${index}`,
      namespace: input.namespace,
      client_id: null,
      mutation_id: ERASE_PLAN_MARKER,
      result: JSON.stringify(part),
      created_at: new Date().toISOString(),
    }));
  }
}

/**
 * Removes the grants, memberships and hierarchy edges `principals` (and
 * their `actors`) hold in other namespaces, and tells each actor what it lost.
 *
 * 1. Plan, before any of those rows is touched (`planRevocations`), and
 *    persist the plan in the erased namespace. A retry adds its own plan of
 *    what is left (rows written since included) and reuses the earlier one,
 *    so what an interrupted call deleted is never recomputed from partial
 *    state.
 * 2. Delete the rows. An active row of a surviving namespace then gets the
 *    delete change an unshare or membership removal records there; a grant's
 *    directory entry goes through a durable outbox task (withDirectoryCleanup).
 * 3. Once the rows are gone, record one revocation change per planned actor
 *    (`__datafn_actor_revocations`, which only that actor's pull acts on):
 *    the access is already lost when a pull reads it, on any page.
 * 4. Delete the plan.
 */
async function eraseHeldRows(
  input: NamespaceEraseInput,
  principals: readonly string[],
  actors: readonly string[],
  unsettled: { tasks: number },
  add: (table: string, count: number) => void,
  owned: OwnedWrite,
  ownedDb: Adapter,
): Promise<void> {
  const { crossNamespaceDb, namespaceColumn } = input;
  const specs: Array<[string, string, readonly string[]]> = [
    [PRINCIPAL_MEMBERSHIPS_TABLE, "actorId", actors],
    [PRINCIPAL_MEMBERSHIPS_TABLE, "principalId", principals],
    [PRINCIPAL_HIERARCHY_TABLE, "parentPrincipalId", principals],
    [PRINCIPAL_HIERARCHY_TABLE, "principalId", principals],
    [GLOBAL_PERMISSIONS_TABLE, "principalId", principals],
  ];
  const held = new Map<string, { table: string; row: Record<string, unknown>; namespace: string }>();
  for (const [table, field, values] of specs) {
    const rows: Record<string, unknown>[] = [];
    for (const chunk of inChunks(values)) {
      for (const row of await whenTableExists(crossNamespaceDb, table, undefined, () => crossNamespaceDb.findMany<Record<string, unknown>>({
        model: table,
        where: [{ field, operator: "in", value: chunk }],
      }), [])) {
        // Exact: a case-insensitive collation (MySQL) also matches other principals.
        if (values.includes(row[field] as string)) rows.push(row);
      }
    }
    for (const row of rows) {
      const rowNamespace = row[namespaceColumn];
      if (typeof row.id !== "string" || typeof rowNamespace !== "string") continue;
      held.set(JSON.stringify([table, rowNamespace, row.id]), { table, row, namespace: rowNamespace });
    }
  }
  const surviving = [...new Set([...held.values()].map((entry) => entry.namespace))]
    .filter((heldNamespace) => heldNamespace !== input.namespace)
    .sort(compareStrings);
  // The delete change of each active row of a surviving namespace goes in
  // the plan too, so a retry records it even once the row is gone. A row
  // revoked earlier took its access away then: its change would revoke, from
  // a member, what the member could not read.
  const heldChanges: HeldChangePart[] = [];
  for (const { table, row, namespace: rowNamespace } of held.values()) {
    if (rowNamespace === input.namespace || (row.revokedAt !== undefined && row.revokedAt !== null)) continue;
    let part = heldChanges[heldChanges.length - 1];
    if (part?.namespace !== rowNamespace || part.changes.length >= HELD_CHANGES_PER_PART) {
      part = { namespace: rowNamespace, changes: [] };
      heldChanges.push(part);
    }
    part.changes.push({
      resource: table,
      id: String(row.id),
      record: Object.fromEntries((HELD_CHANGE_FIELDS[table] ?? ["id"])
        .filter((key) => row[key] !== undefined)
        .map((key) => [key, row[key]])),
    });
  }
  await persistPlan(input, await planRevocations(input, principals, actors, surviving), heldChanges, owned);

  for (const { table, row, namespace: rowNamespace } of held.values()) {
    const removed = await withDirectoryCleanup(
      input,
      ownedDb,
      rowNamespace,
      table === GLOBAL_PERMISSIONS_TABLE ? [row] : [],
      unsettled,
      () => owned(input.db, (tx) => tx.deleteMany({
        model: table,
        where: [{ field: "id", operator: "eq", value: row.id }],
        namespace: rowNamespace,
      })),
    );
    add(table, removed);
  }

  await replayPlan(input, owned);
}

/** The fields that make two grants the same grant (a level change keeps it). */
const GRANT_MATCH_FIELDS = ["resourceType", "resourceNs", "resourceId", "principalId"] as const;
/** The principals whose grants one replay reads; parts needing more stay pending for a later call. */
const REPLAY_GRANT_READS = 100;

/** One replay's reads of a principal's active grants, per surviving namespace and principal. */
type ReplayGrants = Map<string, Promise<Record<string, unknown>[]>>;
/** Thrown, and shared through ReplayGrants, for a read that leaves a plan part pending. */
const PLAN_PART_PENDING = new Error("pending");

/**
 * Whether what `part` records is so: each held row it names is gone, and the
 * actor holds none of its lost grants (each one's principal is no longer the
 * actor's, or no active grant like it is left). A missing table leaves the part pending.
 * Null: a principal past the replay's reads, so the part was not inspected.
 */
async function planPartSettled(input: NamespaceEraseInput, part: PlannedRevocation | HeldChangePart, grants: ReplayGrants): Promise<boolean | null> {
  const { db } = input;
  const read = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
      throw PLAN_PART_PENDING;
    }
  };
  const left = (model: string, where: Parameters<Adapter["findMany"]>[0]["where"]) =>
    read(() => db.findMany<Record<string, unknown>>({ model, where, namespace: part.namespace }));
  try {
    if ("changes" in part) {
      for (const resource of new Set(part.changes.map((change) => change.resource))) {
        for (const ids of inChunks(part.changes.filter((change) => change.resource === resource).map((change) => change.id))) {
          if ((await left(resource, [{ field: "id", operator: "in", value: ids }])).length > 0) return false;
        }
      }
      return true;
    }
    // Grants still there come first: the actor's principals matter only for them.
    const kept = new Set<string>();
    for (const principal of new Set(part.lostGrants.map((grant) => String(grant.principalId)))) {
      const key = JSON.stringify([part.namespace, principal]);
      if (!grants.has(key)) {
        if (grants.size >= REPLAY_GRANT_READS) return null;
        grants.set(key, left(GLOBAL_PERMISSIONS_TABLE, [{ field: "principalId", operator: "eq", value: principal }])
          .then((rows) => rows.filter((row) => row.revokedAt === undefined || row.revokedAt === null)));
      }
      const active = await grants.get(key)!;
      const same = (grant: Record<string, unknown>) => (row: Record<string, unknown>) =>
        GRANT_MATCH_FIELDS.every((field) => (row[field] ?? null) === (grant[field] ?? null));
      if (part.lostGrants.some((grant) => grant.principalId === principal && active.some(same(grant)))) kept.add(principal);
    }
    if (kept.size === 0) return true;
    const held = (await resolveEffectivePrincipals({
      namespace: part.namespace, actorId: part.actorId,
      store: adapterPrincipalStore(db, { read: (_model, _namespace, work) => read(work) }),
    })).effectivePrincipals;
    return !held.some((principal) => kept.has(principal));
  } catch (error) {
    if (error === PLAN_PART_PENDING) return false;
    // As in planRevocations: such an actor reads nothing there.
    if (error instanceof DatafnExecutionError && error.code === "DFQL_INVALID") return true;
    throw error;
  }
}

/** A planned change is recorded and its plan row dropped in one transaction, which both tables must roll back with. */
async function verifyReplayTables(db: Adapter): Promise<void> {
  for (const table of [IDEMPOTENCY_TABLE, CHANGES_TABLE] as const) {
    await verifyNamespaceReceiptTransaction(db, table).catch((error) => {
      throw error instanceof NamespaceEraseFenceError && !error.retryable
        ? new DatafnNamespaceEraseError("DATAFN_NAMESPACE_ERASE_UNSUPPORTED",
          `table "${table}" must use the InnoDB engine; run ALTER TABLE ${table} ENGINE=InnoDB, then call the erase again (${error.message})`)
        : error;
    });
  }
}

/**
 * Records every settled part of the namespace's erase plan, this call's and
 * earlier ones' (a repeated part only deletes or revokes again what is
 * already gone), deleting each part once recorded, so a retry records none
 * twice. A part another call wrote since is still to be recorded; one whose
 * rows are still there (an earlier call, for other principals, stopped
 * before removing them) stays pending, counted in `deferred` so the next
 * call reaches the parts behind it first.
 */
async function replayPlan(input: NamespaceEraseInput, owned: OwnedWrite): Promise<void> {
  const grants: ReplayGrants = new Map();
  const rows = (await input.db.internal.findMany(IDEMPOTENCY_TABLE, planWhere(input.namespace)))
    .map((row) => ({ row, part: JSON.parse(String(row.result)) as (PlannedRevocation | HeldChangePart) & { deferred?: number } }))
    .sort((a, b) => (a.part.deferred ?? 0) - (b.part.deferred ?? 0));
  for (const { row, part } of rows) {
    const where = [...planWhere(input.namespace), { field: "id", op: "eq" as const, value: row.id }];
    const settled = await planPartSettled(input, part, grants);
    if (settled === false) {
      const result = JSON.stringify({ ...part, deferred: (part.deferred ?? 0) + 1 });
      await owned(input.db, (tx) => tx.internal.update(IDEMPOTENCY_TABLE, where, { result }));
    }
    if (!settled) continue;
    const changes = "changes" in part ? part.changes : [{
      resource: ACTOR_REVOCATIONS_RESOURCE,
      id: `${input.namespace}:${part.actorId}`,
      record: { actorId: part.actorId, lostGrants: part.lostGrants },
    }];
    const drop = (db: Adapter) => db.internal.delete(IDEMPOTENCY_TABLE, where);
    // With the fence, in one transaction: a call another one took over records nothing, and no part is recorded twice.
    const fenced = supportsNamespaceEraseFence(input.db);
    await input.recordDeletes(part.namespace, changes, fenced ? (work) => owned(input.db, async (tx) => {
      await verifyReplayTables(tx);
      await work(tx);
      await drop(tx);
    }) : undefined);
    if (!fenced) await drop(input.db);
  }
}

/** A table an erase tombstones and deletes, read in key order a page at a time. */
interface ErasedTable {
  /** The name counts are reported under. */
  name: string;
  /** The key its tombstone cursor is saved under. */
  key: string;
  /** The resources its changes are recorded under. */
  resources: readonly string[];
  /** Rows after `after` (null: no table), and the key the page ends at. */
  page(after: unknown): Promise<{ rows: Record<string, unknown>[]; done: boolean; next: unknown } | null>;
  /** De-indexes a page's rows before their tombstones (a cascade may delete them unseen). */
  deindex?(rows: Record<string, unknown>[]): Promise<void>;
  /** The key a cursor resumes after, past `row`. */
  keyOf(row: Record<string, unknown>): unknown;
  /** The delete change of a row, or of the record a change names (null: none). */
  tombstone(row: Record<string, unknown>): NamespaceEraseChange | null;
  retombstone(change: Record<string, unknown>): NamespaceEraseChange | null;
}

/** An erased join table, with the columns its endpoints are stored in. */
interface ErasedJoinTable extends ErasedTable {
  from: string;
  to: string;
}

function resourceTableOf(input: NamespaceEraseInput, model: string): ErasedTable {
  const { db, namespace } = input;
  return {
    name: model,
    key: `resource:${model}`,
    resources: [model],
    page: async (after) => {
      const rows = await whenTableExists(db, model, namespace, () => db.findMany<Record<string, unknown>>({
        model,
        where: after === undefined ? [] : [{ field: "id", operator: "gt", value: after }],
        namespace,
        select: ["id"],
        orderBy: [{ field: "id", direction: "asc" }],
        limit: PAGE_SIZE,
      }), null);
      return rows && { rows, done: rows.length < PAGE_SIZE, next: rows[rows.length - 1]?.id ?? after };
    },
    keyOf: (row) => row.id,
    deindex: !input.searchProvider ? undefined : (rows) => deindexRows(input, model, rows.map((row) => row.id).filter((id): id is string => typeof id === "string")),
    tombstone: (row) => (typeof row.id === "string" ? { resource: model, id: row.id, record: null } : null),
    retombstone: (change) => ({ resource: model, id: String(change.record_id), record: null }),
  };
}

/**
 * A join table: its delete changes name the endpoints pull removes. Rows are
 * read in (from, to) order: after a key, the rest of its `from` value first.
 */
function joinTableOf(input: NamespaceEraseInput, table: string, relation: DatafnRelationSchema): ErasedJoinTable {
  const { db, namespace, schema } = input;
  const from = relation.joinColumns?.from || "from";
  const to = relation.joinColumns?.to || "to";
  const relationName = relation.relation ?? relation.inverse ?? firstEndpoint(relation.to);
  // The writer's store key (relations.ts): a declared endpoint, or for a
  // polymorphic one the discriminator column it stores, when declared.
  const endpointResource = (endpoint: string | readonly string[], stored: unknown, id: string) => {
    const declared = endpointList(endpoint);
    if (declared.length === 1) return declared[0];
    return typeof stored === "string" && declared.includes(stored)
      ? stored
      : resolveEndpointResource(endpoint, id, schema);
  };
  const read = (where: Array<{ field: string; operator: "eq" | "gt"; value: unknown }>, limit: number) =>
    whenTableExists(db, table, namespace, () => db.findMany<Record<string, unknown>>({
      model: table,
      where,
      namespace,
      orderBy: [{ field: from, direction: "asc" }, { field: to, direction: "asc" }, { field: "id", direction: "asc" }],
      limit,
    }), null);
  const keyOf = (row: Record<string, unknown>) => [row[from], row[to], row.id];
  // Rows are read in (from, to, id) order: an edge two stores hold (or a
  // duplicate) is a row of its own, so a page boundary between them loses
  // neither. After a key: its edge's later ids, its `from` value's later
  // edges, then later `from` values.
  const page = async (after: unknown) => {
    const key = Array.isArray(after) ? after as [unknown, unknown, unknown] : undefined;
    const steps = key
      ? [
        [{ field: from, operator: "eq" as const, value: key[0] }, { field: to, operator: "eq" as const, value: key[1] }, { field: "id", operator: "gt" as const, value: key[2] ?? "" }],
        [{ field: from, operator: "eq" as const, value: key[0] }, { field: to, operator: "gt" as const, value: key[1] }],
        [{ field: from, operator: "gt" as const, value: key[0] }],
      ]
      : [[]];
    const rows: Record<string, unknown>[] = [];
    for (const where of steps) {
      if (rows.length === PAGE_SIZE) break;
      const found = await read(where, PAGE_SIZE - rows.length);
      if (found === null) return null;
      rows.push(...found);
    }
    const last = rows[rows.length - 1];
    return { rows, done: rows.length < PAGE_SIZE, next: last ? keyOf(last) : after };
  };
  const resources = new Set<string>();
  for (const fromResource of endpointList(relation.from)) {
    for (const toResource of endpointList(relation.to)) resources.add(getJoinStoreKey(fromResource, relationName, toResource));
  }
  return {
    name: table,
    key: `join:${table}`,
    resources: [...resources].sort(compareStrings),
    from,
    to,
    page,
    keyOf,
    tombstone: (row) => {
      const fromId = typeof row[from] === "string" ? row[from] as string : "";
      const toId = typeof row[to] === "string" ? row[to] as string : "";
      if (!fromId || !toId) return null;
      const fromResource = endpointResource(relation.from, row.fromResource, fromId);
      const toResource = endpointResource(relation.to, row.toResource, toId);
      if (!fromResource || !toResource) return null;
      return {
        resource: getJoinStoreKey(fromResource, relationName, toResource),
        id: `${fromId}:${toId}`,
        record: { from: fromId, to: toId },
      };
    },
    retombstone: (change) => {
      const edge = joinEdge(change.record);
      return edge === null
        ? null
        : { resource: String(change.resource), id: String(change.record_id), record: JSON.parse(edge) as Record<string, unknown> };
    },
  };
}

/** How far an erase (named by its start) has tombstoned one table. */
interface EraseCursor {
  start: number;
  /** The change-log sequence before the first page read; rows written since may be behind `after`. */
  mark: number;
  after?: unknown;
  done: boolean;
}

const cursorId = (namespace: string, key: string) => `${ERASE_CURSOR_MARKER}:${JSON.stringify([namespace, key])}`;

/**
 * The tombstone cursor of `key` saved by this erase. It is kept with the
 * erase's plan in the namespace's idempotency rows; a lost one only costs
 * a rescan (and repeated delete changes), never a missed row.
 */
async function readCursor(input: NamespaceEraseInput, key: string, start: number): Promise<EraseCursor | undefined> {
  const legacyId = cursorId(input.namespace, key);
  const id = namespaceEraseStorageId(input.db, legacyId);
  const find = async (id: string) => {
    const row = await input.db.internal.findOne(IDEMPOTENCY_TABLE, [{ field: "id", op: "eq", value: id }]);
    return row?.id === id ? row : undefined;
  };
  const row = (await find(id)) ?? (id !== legacyId ? await find(legacyId) : undefined);
  try {
    const cursor = row ? JSON.parse(String(row.result)) as EraseCursor : undefined;
    return cursor?.start === start ? cursor : undefined;
  } catch {
    return undefined;
  }
}

async function saveCursor(input: NamespaceEraseInput, key: string, cursor: EraseCursor, owned: OwnedWrite): Promise<void> {
  const id = namespaceEraseStorageId(input.db, cursorId(input.namespace, key));
  const result = JSON.stringify(cursor);
  // Two transactions: an update that matches no row holds an InnoDB gap lock,
  // on which the inserts of two namespaces' erases could deadlock.
  if (await owned(input.db, (tx) => tx.internal.update(IDEMPOTENCY_TABLE, [{ field: "id", op: "eq", value: id }], { result })) > 0) return;
  await owned(input.db, (tx) => tx.internal.create(IDEMPOTENCY_TABLE, {
    id,
    namespace: input.namespace,
    client_id: null,
    mutation_id: ERASE_CURSOR_MARKER,
    result,
    created_at: new Date().toISOString(),
  }));
}

/** Records the namespace's own delete changes while this call owns the erase: a later one would delete a reused id's new record. */
function recordTombstones(input: NamespaceEraseInput, changes: readonly NamespaceEraseChange[], owned: OwnedWrite): Promise<void> {
  return input.recordDeletes(input.namespace, changes,
    supportsNamespaceEraseFence(input.db) ? (work) => owned(input.db, work) : undefined);
}

/**
 * Tombstones a table's rows page by page from the cursor this erase saved,
 * saving it after each page, so each call makes durable progress under a
 * fixed per-invocation budget and no read covers what an earlier call did.
 */
async function tombstoneTable(
  input: NamespaceEraseInput,
  erase: RunningNamespaceErase,
  mark: number,
  table: ErasedTable,
  cursors: Map<string, EraseCursor | undefined>,
  writeTombstones: boolean,
  assertEraseOwner: () => Promise<void>,
  owned: OwnedWrite,
): Promise<number> {
  // A pass without tombstones only de-indexes: its progress is kept under a
  // key of its own, so a later pass with tombstones still writes every one.
  const key = writeTombstones ? table.key : `deindex:${table.key}`;
  const saved = await readCursor(input, key, erase.startSeq);
  cursors.set(table.key, saved);
  if (saved?.done) return 0;
  const cursor: EraseCursor = { start: erase.startSeq, mark: saved?.mark ?? mark, after: saved?.after, done: false };
  cursors.set(table.key, cursor);
  let tombstones = 0;
  for (;;) {
    const page = await table.page(cursor.after);
    if (page === null) return tombstones;
    await table.deindex?.(page.rows);
    // An adapter without createMany writes a change per statement: the
    // cursor moves after each batch.
    for (let start = 0; writeTombstones && start < page.rows.length; start += TOMBSTONE_BATCH) {
      const batch = page.rows.slice(start, start + TOMBSTONE_BATCH);
      const changes = batch.map(table.tombstone).filter((change) => change !== null);
      if (changes.length > 0) {
        await assertEraseOwner();
        await recordTombstones(input, changes, owned);
        tombstones += changes.length;
      }
      cursor.after = table.keyOf(batch[batch.length - 1]!);
      if (start + TOMBSTONE_BATCH < page.rows.length) await saveCursor(input, key, cursor, owned);
    }
    cursor.after = page.next;
    cursor.done = page.done;
    await saveCursor(input, key, cursor, owned);
    if (page.done) return tombstones;
  }
}

/**
 * Tombstones the records of a table written behind its cursor: those with a
 * change since the cursor's mark, up to the fence. Only those changes are
 * read, so the work grows with writes during the erase, not with history.
 */
async function catchUp(
  input: NamespaceEraseInput,
  erase: RunningNamespaceErase,
  mark: number,
  fence: number,
  table: ErasedTable,
  saved: EraseCursor | undefined,
  assertEraseOwner: () => Promise<void>,
  owned: OwnedWrite,
): Promise<number> {
  const cursor: EraseCursor = saved ?? { start: erase.startSeq, mark, done: true };
  const from = cursor.mark;
  let tombstones = 0;
  const chunks = inChunks(table.resources);
  for (const chunk of chunks) {
    await forEachChangePage(input.db, [
      { field: "namespace", op: "eq", value: input.namespace },
      { field: "resource", op: "in", value: chunk },
      { field: "op", op: "ne", value: "delete" },
      { field: "server_seq", op: "lte", value: fence },
    ], from, async (page) => {
      const changes = page.map(table.retombstone).filter((change) => change !== null);
      if (changes.length === 0) return;
      await assertEraseOwner();
      await recordTombstones(input, changes, owned);
      tombstones += changes.length;
    }, async (serverSeq) => {
      // A retry continues after the pages done (one key set only: each has its own order).
      if (chunks.length === 1) await saveCursor(input, table.key, { ...cursor, mark: serverSeq }, owned);
    });
  }
  // A retry reads only what is written after these.
  if (tombstones > 0) await saveCursor(input, table.key, { ...cursor, mark: fence }, owned);
  return tombstones;
}

/** The keys (`keyOf`) of the records with a change other than a delete above `fence`. */
async function changedSince(
  input: NamespaceEraseInput,
  where: InternalWhereClause[],
  fence: number,
  keyOf: (change: Record<string, unknown>) => string | null,
): Promise<Set<string>> {
  const keys = new Set<string>();
  await forEachChangePage(input.db, [
    { field: "namespace", op: "eq", value: input.namespace },
    { field: "op", op: "ne", value: "delete" },
    ...where,
  ], fence, async (page) => {
    for (const change of page) {
      const key = keyOf(change);
      if (key !== null) keys.add(key);
    }
  }, async () => {});
  return keys;
}

/**
 * Visits a resource's rows of the namespace (`id` and `fields`) in id order,
 * up to READ_CHUNK at a time, leaving out each row written after `fence`.
 * Returns false when the table (or a field) does not exist.
 */
async function forEachFencedChunk(
  input: NamespaceEraseInput,
  model: string,
  fence: number,
  fields: readonly string[],
  fenced: { rows: number },
  visit: (rows: Array<Record<string, unknown> & { id: string }>) => Promise<void>,
): Promise<boolean> {
  const { db, namespace } = input;
  const select = ["id", ...fields];
  for (let after: string | undefined; ;) {
    const rows = await whenTargetExists(tableOf(db, model, namespace, select), () => db.findMany<Record<string, unknown>>({
      model,
      where: after === undefined ? [] : [{ field: "id", operator: "gt", value: after }],
      namespace,
      select,
      orderBy: [{ field: "id", direction: "asc" }],
      limit: PAGE_SIZE,
    }), null);
    if (rows === null) return false;
    const keyed = rows.filter((row): row is Record<string, unknown> & { id: string } => typeof row.id === "string");
    for (const chunk of inChunks(keyed)) {
      const written = await changedSince(input, [
        { field: "resource", op: "eq", value: model },
        { field: "record_id", op: "in", value: chunk.map((row) => row.id) },
      ], fence, (change) => String(change.record_id));
      const kept = chunk.filter((row) => !written.has(row.id));
      fenced.rows += chunk.length - kept.length;
      if (kept.length > 0) await visit(kept);
    }
    if (rows.length < PAGE_SIZE || keyed.length === 0) return true;
    after = keyed[keyed.length - 1]!.id;
  }
}

/**
 * Deletes a join table's rows of the namespace, leaving each edge written
 * after `fence`. Rows are deleted by exact edge: those sharing an endpoint
 * (whichever side groups the page into fewer statements) together.
 */
async function deleteJoinRows(
  input: NamespaceEraseInput,
  table: ErasedJoinTable,
  fence: number,
  assertEraseOwner: () => Promise<void>,
  owned: OwnedWrite,
): Promise<number> {
  const { db, namespace } = input;
  const edgeKey = (from: unknown, to: unknown) => JSON.stringify([from, to]);
  let deleted = 0;
  for (let after: unknown; ;) {
    const page = await table.page(after);
    if (page === null || page.rows.length === 0) return deleted;
    const written = new Set<string>();
    for (const chunk of inChunks(table.resources)) {
      for (const key of await changedSince(input, [{ field: "resource", op: "in", value: chunk }], fence, (change) => {
        const edge = joinEdge(change.record);
        if (edge === null) return null;
        const { from, to } = JSON.parse(edge) as { from: string; to: string };
        return edgeKey(from, to);
      })) written.add(key);
    }
    const rows = page.rows.filter((row) => !written.has(edgeKey(row[table.from], row[table.to])));
    const groups = (side: string, other: string) => {
      const grouped = new Map<unknown, unknown[]>();
      for (const row of rows) grouped.set(row[side], [...(grouped.get(row[side]) ?? []), row[other]]);
      return { side, other, grouped };
    };
    const byFrom = groups(table.from, table.to);
    const byTo = groups(table.to, table.from);
    const { side, other, grouped } = byFrom.grouped.size <= byTo.grouped.size ? byFrom : byTo;
    for (const [value, others] of grouped) {
      for (const chunk of inChunks(others)) {
        await assertEraseOwner();
        deleted += await owned(db, (tx) => tx.deleteMany({
          model: table.name,
          where: [{ field: side, operator: "eq", value }, { field: other, operator: "in", value: chunk }],
          namespace,
        }));
      }
    }
    if (page.done) return deleted;
    after = page.next;
  }
}

/**
 * Strips the payload of the namespace's retained delete changes (an
 * unshare's grant row, a record's last state): a join delete keeps only the
 * endpoints pull removes, every other delete keeps none.
 *
 * Join deletes (and, with more join keys than one statement's binds allow,
 * every delete) are read a page at a time in sequence order from a cursor
 * saved after each page, so a retry under a fixed query budget continues
 * where the last call stopped and no read exceeds a result limit.
 */
async function scrubDeleteChanges(input: NamespaceEraseInput, fence: number, owned: OwnedWrite): Promise<void> {
  const { db, namespace } = input;
  const joinKeys = [...resolveJoinStoreResources(input.schema.relations ?? []).keys()]
    .filter((key) => !input.schema.resources.some((resource) => resource.name === key));
  const fitsOneStatement = joinKeys.length <= READ_CHUNK;
  if (fitsOneStatement) {
    await owned(db, (tx) => tx.internal.update(CHANGES_TABLE, [
      { field: "namespace", op: "eq", value: namespace },
      { field: "op", op: "eq", value: "delete" },
      { field: "server_seq", op: "lte", value: fence },
      ...(joinKeys.length > 0 ? [{ field: "resource", op: "not_in" as const, value: joinKeys }] : []),
    ], { record: null }));
    if (joinKeys.length === 0) return;
  }
  const joinKeySet = new Set(joinKeys);
  // Progress holds only for the join keys it was made under.
  const scope = digestOf([...joinKeys].sort(compareStrings).join("\u0000"));
  await forEachChangePage(db, [
    { field: "namespace", op: "eq", value: namespace },
    { field: "op", op: "eq", value: "delete" },
    { field: "server_seq", op: "lte", value: fence },
    ...(fitsOneStatement ? [{ field: "resource", op: "in" as const, value: joinKeys }] : []),
  ], await namespaceEraseScrubCursor(db, namespace, scope), async (page) => {
    const stripped: unknown[] = [];
    for (const change of page) {
      if (change.record == null) continue;
      if (!joinKeySet.has(String(change.resource))) {
        stripped.push(change.id);
        continue;
      }
      const edge = joinEdge(change.record);
      if (edge === change.record) continue;
      await owned(db, (tx) => tx.internal.update(CHANGES_TABLE, [{ field: "id", op: "eq", value: change.id }], { record: edge }));
    }
    if (stripped.length > 0) {
      await owned(db, (tx) => tx.internal.update(CHANGES_TABLE, [{ field: "id", op: "in", value: stripped }], { record: null }));
    }
  }, (serverSeq) => saveNamespaceEraseScrubCursor(db, namespace, scope, serverSeq, owned));
}

/**
 * Visits the changes matching `where` above `after` in sequence order, a page
 * at a time, calling `saved` after each page with the sequence every change
 * up to which has been visited. Changes sharing the sequence a page ends at
 * are read together in id order, so a page boundary never skips one.
 */
async function forEachChangePage(
  db: Adapter,
  where: InternalWhereClause[],
  after: number,
  visit: (page: Record<string, unknown>[]) => Promise<void>,
  saved: (serverSeq: number) => Promise<void>,
): Promise<void> {
  for (;;) {
    const page = await db.internal.findMany(CHANGES_TABLE, [...where, { field: "server_seq", op: "gt", value: after }], {
      orderBy: "server_seq",
      limit: CHANGE_PAGE_SIZE,
    });
    if (page.length < CHANGE_PAGE_SIZE) {
      if (page.length > 0) await visit(page);
      return;
    }
    const last = Number(page[page.length - 1]?.server_seq);
    await visit(page.filter((change) => Number(change.server_seq) !== last));
    for (let afterId: unknown; ;) {
      const tie = await db.internal.findMany(CHANGES_TABLE, [
        ...where,
        { field: "server_seq", op: "eq", value: last },
        ...(afterId === undefined ? [] : [{ field: "id", op: "gt" as const, value: afterId }]),
      ], { orderBy: "id", limit: CHANGE_PAGE_SIZE });
      if (tie.length > 0) await visit(tie);
      if (tie.length < CHANGE_PAGE_SIZE) break;
      afterId = tie[tie.length - 1]?.id;
    }
    after = last;
    await saved(after);
  }
}

/** FNV-1a, as a short stable name for a set of join keys. */
function digestOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/** A join delete's payload as pull reads it, its endpoints only (null when it names none). */
function joinEdge(record: unknown): string | null {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(String(record)) as Record<string, unknown> | null;
  } catch {
    // Not a payload pull can read: drop it.
  }
  return parsed !== null && typeof parsed === "object" && typeof parsed.from === "string" && typeof parsed.to === "string"
    ? JSON.stringify({ from: parsed.from, to: parsed.to })
    : null;
}

/**
 * Removes a resource's records from the search index. The tombstone pass
 * de-indexes each row (a cascade may delete it unseen) and its delete does
 * again: a write in between may have re-indexed it. Failures propagate.
 */
async function deindexRows(input: NamespaceEraseInput, model: string, ids: readonly string[]): Promise<void> {
  if (!input.searchProvider || ids.length === 0) return;
  await input.searchProvider.updateIndices({
    resource: model,
    records: ids.map((id) => ({
      id,
      __ns: input.namespace,
      ...(input.searchRegionId ? { __region: input.searchRegionId } : {}),
    })),
    operation: "delete",
    ...(input.searchRegionId ? { regionId: input.searchRegionId } : {}),
  });
}

/**
 * De-indexes the rows a delete of `model`'s `ids` cascades to, and theirs: a
 * database cascade deletes them unseen, after a write may have indexed them
 * again since the tombstone pass.
 */
async function deindexCascades(
  input: NamespaceEraseInput,
  cascades: ResourceErasePlan["cascades"],
  model: string,
  ids: readonly string[],
  seen: Set<string>,
): Promise<void> {
  if (!input.searchProvider) return;
  const { db, namespace } = input;
  for (const { resource, field } of cascades.filter((entry) => entry.parent === model)) {
    for (const chunk of inChunks(ids)) {
      const rows = await whenTargetExists(tableOf(db, resource, namespace, ["id", field]), () => db.findMany<Record<string, unknown>>({
        model: resource,
        where: [{ field, operator: "in", value: chunk }],
        namespace,
        select: ["id"],
      }), []);
      const children = rows.map((row) => row.id)
        .filter((id): id is string => typeof id === "string" && !seen.has(JSON.stringify([resource, id])));
      for (const id of children) seen.add(JSON.stringify([resource, id]));
      await deindexRows(input, resource, children);
      await deindexCascades(input, cascades, resource, children, seen);
    }
  }
}

/** Each fenced row's id and the ids its `selfReferences` hold, other than its own. */
async function selfReferenceGraph(
  input: NamespaceEraseInput,
  model: string,
  selfReferences: readonly string[],
  fence: number,
  fenced: { rows: number },
): Promise<Map<string, string[]>> {
  const parents = new Map<string, string[]>();
  // Without the table or the column there is no key: the id-order delete.
  await forEachFencedChunk(input, model, fence, selfReferences, fenced, async (rows) => {
    for (const row of rows) {
      parents.set(row.id, selfReferences.map((field) => row[field])
        .filter((parent): parent is string => typeof parent === "string" && parent !== row.id));
    }
  });
  return parents;
}

/**
 * Removes the rows no other row references from `parents`, round by round,
 * calling `remove` with each round's ids; what is left references each other in a cycle.
 */
async function peelLeaves(parents: Map<string, string[]>, remove: (ids: string[]) => Promise<void>): Promise<void> {
  const children = new Map<string, number>();
  for (const ids of parents.values()) {
    for (const parent of ids) if (parents.has(parent)) children.set(parent, (children.get(parent) ?? 0) + 1);
  }
  for (let leaves = [...parents.keys()].filter((id) => !children.has(id)); leaves.length > 0;) {
    await remove(leaves);
    const next: string[] = [];
    for (const id of leaves) {
      for (const parent of parents.get(id) ?? []) {
        const left = (children.get(parent) ?? 0) - 1;
        children.set(parent, left);
        if (left === 0 && parents.has(parent)) next.push(parent);
      }
    }
    for (const id of leaves) parents.delete(id);
    leaves = next;
  }
}

/** The self-references of `model` the plan deletes leaves first, and whether any of them is unique. */
function leavesFirstOf(input: NamespaceEraseInput, plan: ResourceErasePlan, model: string) {
  const selfReferences = plan.leavesFirst.filter((entry) => entry.resource === model).map((entry) => entry.field);
  const fields = input.schema.resources.find((resource) => resource.name === model)?.fields ?? [];
  const pointable = selfReferences.filter((field) => !fields.find((entry) => entry.name === field)?.unique);
  return { selfReferences, pointable };
}

/**
 * Refuses, before the detach pass writes to any row, a namespace with a self-reference
 * cycle SQLite (D1) cannot delete: one with a unique self-reference (no value to
 * point a row at) whose rows a RESTRICT key holds, which SQLite checks as each
 * row goes. The adapter that runs CRUD reports the table's keys
 * (`inspectSqliteModel`, SQLite adapters only); metadata it cannot confirm
 * refuses too. So no stored value of the cycle's rows changes. Other adapters
 * (no inspection) keep the fallback in deleteResourceRows.
 */
async function refuseUndeletableCycles(input: NamespaceEraseInput, plan: ResourceErasePlan, fence: number): Promise<void> {
  const inspector = input.db.inspectSqliteModel ? input.db : input.crossNamespaceDb;
  if (!inspector.inspectSqliteModel) return;
  for (const model of plan.order) {
    const { selfReferences, pointable } = leavesFirstOf(input, plan, model);
    if (pointable.length === selfReferences.length) continue;
    const values = new Map<string, Record<string, unknown>>();
    await forEachFencedChunk(input, model, fence, selfReferences, { rows: 0 }, async (rows) => {
      for (const row of rows) values.set(row.id, row);
    });
    const parents = new Map([...values].map(([id, row]) => [id, selfReferences.map((field) => row[field])
      .filter((parent): parent is string => typeof parent === "string" && parent !== id)]));
    await peelLeaves(parents, async () => {});
    if (parents.size === 0) continue;
    // Only a column that points a cycle row at another one can hold the delete.
    const holding = selfReferences.filter((field) =>
      [...parents.keys()].some((id) => values.get(id)?.[field] !== id && parents.has(values.get(id)?.[field] as string)));
    let restrict = true;
    try {
      const report = await inspector.inspectSqliteModel({ model, fields: selfReferences });
      const columns = new Set(holding.map((field) => report.columns[field]?.toLowerCase()));
      restrict = report.foreignKeys.some((key) => key.onDelete === "RESTRICT" &&
        key.targetTable.toLowerCase() === report.table.toLowerCase() &&
        key.sourceColumns.some((column) => columns.has(column.toLowerCase())));
    } catch {
      // Unverified metadata: refuse rather than detach rows a delete may then refuse.
    }
    if (restrict) {
      throw new DatafnNamespaceEraseError("DATAFN_NAMESPACE_ERASE_UNSUPPORTED", model +
        ": SQLite deletes no row of this self-reference cycle (a RESTRICT key holds each row, or the adapter could not confirm its keys); its rows are left as they were");
    }
  }
}

/**
 * Deletes and de-indexes a resource's rows of the namespace (and their revisions), by id, leaving
 * each row written after `fence`. With non-null blocking self-references,
 * rows no other row references go first, round by round, as a database that
 * checks each row (SQLite RESTRICT, MySQL) requires. Search failures
 * propagate.
 */
async function deleteResourceRows(
  input: NamespaceEraseInput,
  model: string,
  plan: ResourceErasePlan,
  fence: number,
  add: (table: string, count: number) => void,
  assertEraseOwner: () => Promise<void>,
  owned: OwnedWrite,
): Promise<number> {
  const { db, namespace } = input;
  const { cascades } = plan;
  const { selfReferences } = leavesFirstOf(input, plan, model);
  let deleted = 0;
  // De-index, then revisions: an interrupted call leaves the row, so a retry finds both.
  const clearRows = async (ids: string[]) => {
    await deindexRows(input, model, ids);
    await deindexCascades(input, cascades, model, ids, new Set());
    await assertEraseOwner();
    add(REVISIONS_TABLE, await owned(db, (tx) => tx.internal.delete(REVISIONS_TABLE, [
      { field: "namespace", op: "eq", value: namespace },
      { field: "resource", op: "eq", value: model },
      { field: "record_id", op: "in", value: ids },
    ])));
  };
  const remove = async (ids: string[]) => {
    await clearRows(ids);
    deleted += await owned(db, (tx) => tx.deleteMany({ model, where: [{ field: "id", operator: "in", value: ids }], namespace }));
  };
  const fenced = { rows: 0 };
  if (selfReferences.length > 0) {
    const parents = await selfReferenceGraph(input, model, selfReferences, fence, fenced);
    await peelLeaves(parents, async (leaves) => {
      for (const chunk of inChunks(leaves)) await remove(chunk);
    });
    // Rows left reference each other in a cycle (a -> b -> a, written by an
    // update): point each at itself, which the key accepts and a delete of
    // the row satisfies, then delete them together. A unique column cannot
    // point there (its predecessor in the cycle holds that value), so those
    // rows go in one statement, which a key checked at the end of the
    // statement (the default) accepts.
    const { pointable } = leavesFirstOf(input, plan, model);
    const pointCycleRow = async (id: string) => {
      await owned(db, (tx) => tx.updateMany({
        model,
        where: [{ field: "id", operator: "eq", value: id }],
        data: Object.fromEntries(pointable.map((field) => [field, id])),
        namespace,
      }));
    };
    if (pointable.length === selfReferences.length) for (const id of parents.keys()) await pointCycleRow(id);
    // SQLite (D1) checks a RESTRICT key as each row goes, so no order or
    // statement deletes such a cycle, and a unique key leaves no value to
    // point a row at: the erase refuses, before any delete (the clears before
    // it a retry repeats). The failed statement deleted nothing. DATA-130
    // tracks a rename the adapter confirms. `ids` undefined: every row of the namespace.
    const deleteCycle = async (ids?: string[]): Promise<number> => {
      const byId = (values: string[]) => [{ field: "id", operator: "in" as const, value: values }];
      await assertEraseOwner();
      try {
        return await owned(db, (tx) => tx.deleteMany({ model, where: ids ? byId(ids) : [], namespace }));
      } catch (error) {
        if (pointable.length > 0 && errorChainMatches(error, new Set(["23503", 1451, "1451", "ER_ROW_IS_REFERENCED_2"]),
          /Cannot delete or update a parent row: a foreign key constraint fails/i)) {
          for (const id of parents.keys()) await pointCycleRow(id);
          await assertEraseOwner();
          return owned(db, (tx) => tx.deleteMany({ model, where: ids ? byId(ids) : [], namespace }));
        }
        if (!errorChainMatches(error, new Set(["SQLITE_CONSTRAINT_FOREIGNKEY"]), /FOREIGN KEY constraint failed/i)) throw error;
        throw new DatafnNamespaceEraseError("DATAFN_NAMESPACE_ERASE_UNSUPPORTED", model +
          ": SQLite deletes no row of this self-reference cycle (a RESTRICT key holds each row); its rows are left as they were");
      }
    };
    // More of them than a statement binds go in one namespace-wide statement,
    // only when no row of the resource was written after the fence.
    if (pointable.length < selfReferences.length && parents.size > READ_CHUNK && fenced.rows === 0) {
      for (const chunk of inChunks([...parents.keys()])) await clearRows(chunk);
      return deleted + await deleteCycle();
    }
    if (pointable.length < selfReferences.length && parents.size > 0) {
      const ids = [...parents.keys()];
      await clearRows(ids);
      deleted += await deleteCycle(ids);
    }
  }
  await forEachFencedChunk(input, model, fence, [], fenced, (rows) => remove(rows.map((row) => row.id)));
  return deleted;
}

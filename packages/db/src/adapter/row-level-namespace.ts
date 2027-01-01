import { OperationNotSupportedError } from './errors.js';
import { isTextSearch } from './icontains.js';
/**
 * Row-level namespace isolation wrapper for database adapters.
 *
 * Wraps a DatabaseAdapter to automatically inject namespace filtering on reads
 * and stamp namespace on writes, providing tenant/user-level data isolation.
 */

import type {
  Adapter,
  DeleteManyParams,
  RowLevelNamespaceConfig,
  TransactionAdapter,
  WhereClause,
  WhereNode,
} from './types.js';
import { inheritAdapterCodecs } from './schema-codecs.js';
import { isUnfilteredWhere, isWhereGroup, listSupportedWhereClauses, listWhereClauses, markScopeClause } from './where-groups.js';
import { carryDeleteReturningScopes } from './delete-returning-scope.js';
import { withRowNamespaceColumn } from './row-namespace-scope.js';

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

export class NamespaceRequiredError extends Error {
  public readonly code = 'NAMESPACE_REQUIRED';

  constructor() {
    super('Row-level namespace is enabled but no namespace was provided');
    this.name = 'NamespaceRequiredError';
  }
}

// ---------------------------------------------------------------------------
// Resolved config (all defaults applied)
// ---------------------------------------------------------------------------

interface ResolvedConfig {
  columnName: string;
  mandatory: boolean;
}

function resolveConfig(config: RowLevelNamespaceConfig): ResolvedConfig {
  const columnName = config.columnName?.trim() ?? '__ns';
  if (!columnName) {
    throw new Error('row-level namespace columnName cannot be blank');
  }

  return {
    columnName,
    mandatory: config.mandatory ?? true,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function assertNamespace(
  ns: string | undefined | null,
  mandatory: boolean,
): asserts ns is string {
  if (mandatory && (!ns || ns === '')) {
    throw new NamespaceRequiredError();
  }
}

function resolveNamespace(
  ns: string | undefined | null,
  mandatory: boolean,
): string | undefined {
  assertNamespace(ns, mandatory);
  return ns ?? undefined;
}

/** AND a clause onto the whole tree: the last top-level clause joins everything before it. */
function appendWhere(
  existing: WhereNode[] | undefined,
  clause: WhereClause,
): WhereNode[] {
  return [...(existing ?? []), clause];
}

function withNamespaceWhere(
  where: WhereNode[] | undefined,
  col: string,
  namespace: string | undefined,
): WhereNode[] | undefined {
  if (!namespace) {
    return where;
  }
  const operator = listWhereClauses(where).some((clause) => clause.operator === 'eq_exact') ? 'eq_exact' : 'eq';
  return appendWhere(where, markScopeClause({ field: col, operator, value: namespace }));
}

/** Whether a field names the column in any spelling SQL resolves to it: qualified, padded or in another case. */
function refersToColumn(field: string, col: string): boolean {
  const normalize = (name: string) => name.split('.').map((part) => part.trim()).join('.').toLowerCase();
  const [reference, column] = [normalize(field), normalize(col)];
  return reference === column || reference.endsWith(`.${column}`);
}

function removeNamespaceWhere(
  where: WhereNode[] | undefined,
  col: string,
): WhereNode[] | undefined {
  return where?.filter((clause) => {
    if (listWhereClauses([clause]).some(({ operator, field }) => isTextSearch(operator) && refersToColumn(field, col))) {
      throw new TypeError('The namespace column cannot be searched; use the namespace parameter');
    }
    if (isWhereGroup(clause)) {
      // Dropping the clause could widen an update or delete, for example under `not`.
      if (listWhereClauses([clause]).some(({ field }) => field === col)) {
        throw new TypeError('A where group cannot filter on the namespace column; use the namespace parameter');
      }
      return true;
    }
    if (clause.field !== col) return true;
    if (clause.operator === 'eq_exact') {
      throw new TypeError('Use the namespace parameter to scope an exact text predicate');
    }
    if (clause.operator === 'json_array_contains_any') {
      throw new TypeError('The namespace column does not hold a JSON array; use the namespace parameter');
    }
    return false;
  });
}

function sanitizeConflictTarget(
  conflictTarget: string | string[] | undefined,
  col: string,
  namespace: string | undefined,
): string | string[] | undefined {
  if (!conflictTarget) {
    return undefined;
  }

  const visibleTargets = (
    Array.isArray(conflictTarget) ? conflictTarget : [conflictTarget]
  ).filter((field) => field !== col);

  if (visibleTargets.length === 0) {
    return undefined;
  }

  const deduped = Array.from(
    new Set(namespace ? [...visibleTargets, col] : visibleTargets),
  );

  if (!Array.isArray(conflictTarget) && !namespace && deduped.length === 1) {
    return deduped[0];
  }

  return deduped;
}

function stripColumn<T>(record: T, col: string): T {
  if (!record || typeof record !== 'object') return record;
  const copy = { ...record } as Record<string, unknown>;
  delete copy[col];
  return copy as T;
}

function stripColumnFromArray<T>(records: T[], col: string): T[] {
  return records.map((r) => stripColumn(r, col));
}

function stampData(
  data: Record<string, any>,
  col: string,
  ns: string | undefined,
): Record<string, any> {
  if (!ns) {
    return data;
  }
  return { ...data, [col]: ns };
}

function removeColumnFromData(
  data: Record<string, any>,
  col: string,
): Record<string, any> {
  if (!(col in data)) return data;
  const copy = { ...data };
  delete copy[col];
  return copy;
}

type NamespaceWrappedSource = Omit<Adapter, 'transaction' | 'close'> & Pick<TransactionAdapter, 'deleteManyReturning'>;

function createNamespaceWrappedBase(
  adapter: NamespaceWrappedSource,
  { columnName: col, mandatory }: ResolvedConfig,
): NamespaceWrappedSource {
  const deleteManyReturning = typeof adapter.deleteManyReturning === 'function'
    ? adapter.deleteManyReturning.bind(adapter)
    : undefined;
  // Check support here too, so an adapter that ignores groups never receives one.
  const visibleTree = (where: WhereNode[] | undefined) => {
    const present = where?.filter(() => true); // Skip the holes of a sparse list.
    listSupportedWhereClauses(present, adapter);
    return removeNamespaceWhere(present, col);
  };
  const buildScopedWhere = (where: WhereNode[] | undefined, namespace: string | undefined) =>
    withNamespaceWhere(visibleTree(where), col, namespace) ?? [];
  const scopeWrite = <T extends object>(params: T, namespace: string | undefined): T =>
    namespace ? withRowNamespaceColumn(params, col) : params;
  return {
    // --- Pass-through metadata ---
    id: adapter.id,
    name: adapter.name,
    version: adapter.version,
    capabilities: adapter.capabilities,

    // --- Pass-through internal and raw SQL (NOT wrapped) ---
    internal: adapter.internal,
    rawSql: adapter.rawSql,
    ...(adapter.inspectSqliteModel && {
      inspectSqliteModel: adapter.inspectSqliteModel.bind(adapter),
    }),

    // --- CRUD ---
    async create(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      const data = stampData(removeColumnFromData(params.data, col), col, namespace);
      const result = await adapter.create(scopeWrite({ ...params, data }, namespace));
      return stripColumn(result, col);
    },

    async createMany(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      const data = params.data.map((d) =>
        stampData(removeColumnFromData(d, col), col, namespace),
      );
      const results = await adapter.createMany(scopeWrite({ ...params, data }, namespace));
      return stripColumnFromArray(results, col);
    },

    async findOne(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      const result = await adapter.findOne({
        ...params,
        where: buildScopedWhere(params.where, namespace),
      });
      return result ? stripColumn(result, col) : null;
    },

    ...(adapter.findRelatedPage && {
      async findRelatedPage<T>(params: Parameters<NonNullable<Adapter['findRelatedPage']>>[0]) {
        const namespace = resolveNamespace(params.namespace, mandatory);
        if (namespace && !adapter.findRelatedPageInNamespace) {
          throw new OperationNotSupportedError('findRelatedPage with namespace isolation', adapter.id);
        }
        const page = namespace
          ? await adapter.findRelatedPageInNamespace!<T>(params, { field: col, value: namespace })
          : await adapter.findRelatedPage!<T>(params);
        return { ...page, rows: page.rows.map(row => stripColumn(row, col)) };
      },
    }),

    async findMany(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      const results = await adapter.findMany({
        ...params,
        where: buildScopedWhere(params.where, namespace),
      });
      return stripColumnFromArray(results, col);
    },

    async update(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      const visibleWhere = visibleTree(params.where);
      if (isUnfilteredWhere(visibleWhere)) {
        throw new Error('update requires a non-empty where clause; use updateMany to update all rows');
      }
      const data = removeColumnFromData(params.data, col);
      const result = await adapter.update({
        ...params,
        where: withNamespaceWhere(visibleWhere, col, namespace) ?? [],
        data,
      });
      return stripColumn(result, col);
    },

    async updateMany(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      const data = removeColumnFromData(params.data, col);
      return adapter.updateMany({
        ...params,
        where: buildScopedWhere(params.where, namespace),
        data,
      });
    },

    async delete(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      const visibleWhere = visibleTree(params.where);
      if (isUnfilteredWhere(visibleWhere)) {
        throw new Error('delete requires a non-empty where clause; use deleteMany to delete all rows');
      }
      return adapter.delete({
        ...params,
        where: withNamespaceWhere(visibleWhere, col, namespace) ?? [],
      });
    },

    async deleteMany(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      return adapter.deleteMany({
        ...params,
        where: buildScopedWhere(params.where, namespace),
      });
    },

    ...(deleteManyReturning && {
      async deleteManyReturning<T = any>(params: DeleteManyParams): Promise<T[]> {
        const namespace = resolveNamespace(params.namespace, mandatory);
        const scope = { columnName: col, hasPredicate: !!namespace };
        const rows = await deleteManyReturning<T>(carryDeleteReturningScopes(params, {
          ...params,
          where: buildScopedWhere(params.where, namespace),
        }, scope));
        // Drivers may also remove physical names; the logical field is never returned.
        return stripColumnFromArray(rows, col);
      },
    }),

    async upsert(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      const create = stampData(removeColumnFromData(params.create, col), col, namespace);
      const update = removeColumnFromData(params.update, col);
      const conflictTarget = sanitizeConflictTarget(
        params.conflictTarget,
        col,
        namespace,
      );
      const result = await adapter.upsert(scopeWrite({
        ...params,
        where: buildScopedWhere(params.where, namespace),
        create,
        update,
        conflictTarget,
      }, namespace));
      return stripColumn(result, col);
    },

    async count(params) {
      const namespace = resolveNamespace(params.namespace, mandatory);
      return adapter.count({
        ...params,
        where: buildScopedWhere(params.where, namespace),
      });
    },

    // --- Lifecycle pass-through ---
    initialize: () => adapter.initialize(),
    isHealthy: () => adapter.isHealthy(),

    // --- Schema management pass-through ---
    getSchemaVersion: (ns) => adapter.getSchemaVersion(ns),
    setSchemaVersion: (ns, v) => adapter.setSchemaVersion(ns, v),
    validateSchema: (s) => adapter.validateSchema(s),

    // Optional schema creation
    createSchema: adapter.createSchema
      ? (params) => adapter.createSchema!(params)
      : undefined,
  };
}

function wrapTransactionAdapter(
  trx: TransactionAdapter,
  config: ResolvedConfig,
): TransactionAdapter {
  return inheritAdapterCodecs(trx, {
    ...createNamespaceWrappedBase(trx, config),
    commit: () => trx.commit(),
    rollback: () => trx.rollback(),
  });
}

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

/**
 * Wraps an Adapter with row-level namespace isolation.
 *
 * When enabled:
 * - Reads: `__ns` WHERE clause is prepended to every query.
 * - Writes: `__ns` is stamped into create data.
 * - Updates: `__ns` is stripped from update data (immutable).
 * - Outputs: `__ns` is stripped from all returned records.
 * - Internal CRUD (`adapter.internal`) is NOT affected.
 */
export function wrapWithRowLevelNamespace(
  adapter: Adapter,
  config: RowLevelNamespaceConfig,
): Adapter;
export function wrapWithRowLevelNamespace(
  adapter: TransactionAdapter,
  config: RowLevelNamespaceConfig,
): TransactionAdapter;
export function wrapWithRowLevelNamespace(
  adapter: Adapter | TransactionAdapter,
  config: RowLevelNamespaceConfig,
): Adapter | TransactionAdapter {
  if (!config.enabled) return adapter;

  const resolvedConfig = resolveConfig(config);
  if (!('transaction' in adapter)) return wrapTransactionAdapter(adapter, resolvedConfig);

  const wrapped: Adapter = {
    ...createNamespaceWrappedBase(adapter, resolvedConfig),
    ...('commit' in adapter && typeof adapter.commit === 'function' && { commit: adapter.commit.bind(adapter) }),
    ...('rollback' in adapter && typeof adapter.rollback === 'function' && { rollback: adapter.rollback.bind(adapter) }),

    // --- Transaction: wrap child adapter ---
    async transaction(callback, options) {
      return adapter.transaction(async (trx) => {
        return callback(wrapTransactionAdapter(trx, resolvedConfig));
      }, options);
    },

    close: () => adapter.close(),
  };

  return inheritAdapterCodecs(adapter, wrapped);
}

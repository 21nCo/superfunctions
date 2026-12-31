import { hasRelatedPageIndexes, relatedPageMethods } from '../../adapter/related-page.js';
/**
 * In-memory adapter for testing
 */

import { createMemoryRelatedPages } from './related-page.js';
import { randomUUID } from 'node:crypto';
import { createAdapterFactory } from '../../adapter/factory.js';
import { getRowNamespaceColumn } from '../../adapter/row-namespace-scope.js';
import { ConstraintViolationError, NotFoundError } from '../../adapter/errors.js';
import { icontains } from '../../adapter/icontains.js';
import { like } from './like.js';
import { evaluateWhere, isUnfilteredWhere } from '../../adapter/where-groups.js';
import { assertJsonArrayMembershipValue, jsonArrayContainsAny } from '../../adapter/json-array-membership.js';
import type {
  Adapter,
  AdapterSchemaInput,
  CreateParams,
  FindOneParams,
  FindManyParams,
  UpdateParams,
  DeleteParams,
  CreateManyParams,
  UpdateManyParams,
  DeleteManyParams,
  UpsertParams,
  CountParams,
  WhereClause,
  WhereNode,
  OrderBy,
  TransactionAdapter,
  TableSchema,
  ValidationResult,
  HealthStatus,
  InternalCrud,
  InternalColumnDef,
} from '../../adapter/types.js';
import { inheritAdapterCodecs, normalizeAdapterSchema } from '../../adapter/schema-codecs.js';
export {
  createMemoryAtomicKVStore,
  createMemoryIndexedDirectoryStore,
  createMemoryRuntimeStores,
} from './stores.js';

export interface MemoryAdapterConfig {
  /**
   * @deprecated Function authors should wrap incoming adapters with
   * `wrapWithSchema(adapter, getSchema(...))` inside their create/init function.
   * This option remains for compatibility and app-level direct adapter usage.
   */
  adapterSchema?: AdapterSchemaInput;
  namespace?: {
    enabled: boolean;
    separator?: string;
    prefix?: string;
  };
  debug?: boolean;
  observeRelatedPageWork?: (work: Readonly<{ probes: number; comparisons: number; candidates: number }>) => void;
}

function isNullish(value: unknown): boolean {
  return value === null || value === undefined;
}

type MemoryInternalSnapshot = {
  store: Map<string, Map<string, Record<string, unknown>>>;
  ensuredTables: Set<string>;
};

type MemoryInternalCrudState = {
  crud: InternalCrud;
  snapshot(): MemoryInternalSnapshot;
  restore(snapshot: MemoryInternalSnapshot): void;
};

function createMemoryInternalCrud(): MemoryInternalCrudState {
  const internalStore = new Map<string, Map<string, Record<string, unknown>>>();
  const ensuredTables = new Set<string>();
  const TABLE_NAME_RE = /^__datafn_[a-z0-9_]+$/;

  function matchesInternalWhere(
    record: Record<string, unknown>,
    where: Array<{ field: string; op: string; value: unknown }>,
  ): boolean {
    return where.every((w) => {
      const val = record[w.field];
      switch (w.op) {
        case 'eq': return w.value === null ? isNullish(val) : val === w.value;
        case 'ne': return w.value === null ? !isNullish(val) : val !== w.value;
        case 'in':
          return Array.isArray(w.value) && w.value.includes(val);
        case 'not_in':
          return Array.isArray(w.value) && !w.value.includes(val);
        case 'gt': return (val as number) > (w.value as number);
        case 'gte': return (val as number) >= (w.value as number);
        case 'lt': return (val as number) < (w.value as number);
        case 'lte': return (val as number) <= (w.value as number);
        default: throw new Error(`Unsupported internal CRUD operator: ${w.op}`);
      }
    });
  }

  const crud: InternalCrud = {
    async ensureTable(name: string, _columns: InternalColumnDef[]): Promise<void> {
      if (!TABLE_NAME_RE.test(name)) {
        throw new Error(`ensureTable: table name must start with "__datafn_": "${name}"`);
      }
      if (ensuredTables.has(name)) return;
      if (!internalStore.has(name)) {
        internalStore.set(name, new Map());
      }
      ensuredTables.add(name);
    },

    async create(
      table: string,
      data: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      if (!internalStore.has(table)) {
        internalStore.set(table, new Map());
      }
      const store = internalStore.get(table)!;
      const id = (data.id as string) || randomUUID();
      const record = { ...data, id };
      store.set(id, record);
      return record;
    },

    async findOne(
      table: string,
      where: Array<{ field: string; op: string; value: unknown }>,
    ): Promise<Record<string, unknown> | null> {
      const store = internalStore.get(table);
      if (!store) return null;
      for (const record of store.values()) {
        if (matchesInternalWhere(record, where)) return { ...record };
      }
      return null;
    },

    async findMany(
      table: string,
      where: Array<{ field: string; op: string; value: unknown }>,
      opts?: { orderBy?: string; limit?: number },
    ): Promise<Record<string, unknown>[]> {
      const store = internalStore.get(table);
      if (!store) return [];
      let results = Array.from(store.values()).filter((r) => matchesInternalWhere(r, where));
      if (opts?.orderBy) {
        const desc = opts.orderBy.startsWith('-');
        const field = desc ? opts.orderBy.slice(1) : opts.orderBy;
        results.sort((a, b) => {
          const av = a[field] as number;
          const bv = b[field] as number;
          const cmp = av < bv ? -1 : av > bv ? 1 : 0;
          return desc ? -cmp : cmp;
        });
      }
      if (typeof opts?.limit === 'number') {
        results = results.slice(0, opts.limit);
      }
      return results.map((r) => ({ ...r }));
    },

    async update(
      table: string,
      where: Array<{ field: string; op: string; value: unknown }>,
      data: Record<string, unknown>,
    ): Promise<number> {
      const store = internalStore.get(table);
      if (!store) return 0;
      let count = 0;
      for (const [id, record] of store.entries()) {
        if (matchesInternalWhere(record, where)) {
          store.set(id, { ...record, ...data });
          count++;
        }
      }
      return count;
    },

    async delete(
      table: string,
      where: Array<{ field: string; op: string; value: unknown }>,
    ): Promise<number> {
      const store = internalStore.get(table);
      if (!store) return 0;
      let count = 0;
      for (const [id, record] of store.entries()) {
        if (matchesInternalWhere(record, where)) {
          store.delete(id);
          count++;
        }
      }
      return count;
    },

    /** EXE-018: Batch create for change-tracking performance */
    async createMany(
      table: string,
      data: Record<string, unknown>[],
    ): Promise<Record<string, unknown>[]> {
      if (!internalStore.has(table)) {
        internalStore.set(table, new Map());
      }
      const tableStore = internalStore.get(table)!;
      const results: Record<string, unknown>[] = [];
      for (const item of data) {
        const id = (item.id as string) || randomUUID();
        const record = { ...item, id };
        tableStore.set(id, record);
        results.push(record);
      }
      return results;
    },
  };

  return {
    crud,
    snapshot() {
      return {
        store: new Map(
          Array.from(internalStore, ([tableName, records]) => [
            tableName,
            new Map(Array.from(records, ([id, record]) => [id, structuredClone(record)])),
          ]),
        ),
        ensuredTables: new Set(ensuredTables),
      };
    },
    restore(snapshot) {
      internalStore.clear();
      for (const [tableName, records] of snapshot.store) {
        internalStore.set(
          tableName,
          new Map(Array.from(records, ([id, record]) => [id, structuredClone(record)])),
        );
      }
      ensuredTables.clear();
      for (const tableName of snapshot.ensuredTables) {
        ensuredTables.add(tableName);
      }
    },
  };
}

/**
 * In-memory adapter for testing
 */
export function memoryAdapter(config?: MemoryAdapterConfig): Adapter {
  let adapter!: Adapter;
  let operationTail = Promise.resolve();
  const internalCrudState = createMemoryInternalCrud();
  const enqueueOperation = <T>(operation: () => Promise<T>): Promise<T> => {
    let releaseOperation!: () => void;
    const previousOperation = operationTail;
    operationTail = new Promise<void>((resolve) => {
      releaseOperation = resolve;
    });

    return (async () => {
      await previousOperation;
      try {
        return await operation();
      } finally {
        releaseOperation();
      }
    })();
  };
  const factory = createAdapterFactory({
    config: {
      adapterId: 'memory',
      adapterName: 'Memory Adapter',
      capabilities: {
        types: {
          json: true,
          dates: true,
          booleans: true,
          bigint: true,
          uuid: true,
          enum: true,
        },
        operations: {
          batch: true,
          upsert: true,
          streaming: false,
          fulltext: false,
          returning: true,
          strictUpdateNotFound: true,
          exactStringEquality: true,
          jsonArrayMembership: true,
          caseInsensitiveContains: true,
          likePatterns: true,
          whereGroups: true,
          orderNullPlacement: true,
        },
        transactions: {
          supported: true,
          nested: false,
        },
        performance: {
          supportsJoins: false,
          supportsPreparedStatements: false,
        },
        schema: {
          migrations: false,
          constraints: false,
          indexes: false,
        },
        advanced: {
          customIdGeneration: true,
          numericIds: true,
          schemaNamespaces: false,
          customTypes: false,
        },
      },
      customIdGenerator: () => randomUUID(),
      namespace: config?.namespace,
      debug: config?.debug,
    },
    adapter: (context) => {
      // In-memory storage
      const store = new Map<string, Map<unknown, any>>();
      const pages = createMemoryRelatedPages(context, config?.observeRelatedPageWork);
      const isolate = <T extends object>(table: string, row: T): T => pages.indexed(table) ? { ...row } : row;
      const schemaVersions = new Map<string, number>();
      const startTime = Date.now();

      const cloneStore = () => new Map(
        Array.from(store, ([tableName, records]) => [
          tableName,
          new Map(Array.from(records, ([id, record]) => [id, structuredClone(record)])),
        ]),
      );

      const restoreStore = (
        storeSnapshot: Map<string, Map<unknown, any>>,
        schemaVersionsSnapshot: Map<string, number>,
      ) => {
        store.clear();
        pages.clear();
        for (const [tableName, records] of storeSnapshot) {
          const restored = new Map(Array.from(records, ([key, record]) => [key, structuredClone(record)]));
          store.set(tableName, restored);
          for (const record of restored.values()) pages.change(tableName, undefined, record);
        }
        schemaVersions.clear();
        for (const [namespace, version] of schemaVersionsSnapshot) {
          schemaVersions.set(namespace, version);
        }
      };

      return {
        ...(hasRelatedPageIndexes(context.schema) && relatedPageMethods(pages.read)),

        async create<T>(params: CreateParams): Promise<T> {
          const tableName = context.getModelName(params.model);

          if (!store.has(tableName)) {
            store.set(tableName, new Map());
          }

          const table = store.get(tableName)!;
          const id = params.data.id || randomUUID();

          const record = { ...params.data, id } as Record<string, any>;

          // A key no row uses means no row has the id, see restoreIdKeys
          if (table.has(id) && isIdTaken(table, record, getRowNamespaceColumn(params))) {
            throw new ConstraintViolationError(
              `UNIQUE constraint failed: record with id "${id}" already exists in ${tableName}`,
              `${tableName}_pkey`,
            );
          }

          pages.change(tableName, undefined, record);
          addRow(table, record);

          if (params.select) {
            const selected: Record<string, any> = {};
            for (const field of params.select) {
              selected[field] = record[field];
            }
            return selected as T;
          }

          return isolate(tableName, record) as T;
        },

        async findOne<T>(params: FindOneParams): Promise<T | null> {
          const tableName = context.getModelName(params.model);
          const table = store.get(tableName);

          if (!table) {
            return null;
          }

          for (const record of table.values()) {
            if (matchesWhere(record, params.where)) {
              if (params.select) {
                const selected: Record<string, any> = {};
                for (const field of params.select) {
                  selected[field] = (record as Record<string, any>)[field];
                }
                return selected as T;
              }
              return isolate(tableName, record) as T;
            }
          }

          return null;
        },

        async findMany<T>(params: FindManyParams): Promise<T[]> {
          const tableName = context.getModelName(params.model);
          const table = store.get(tableName);

          if (!table) {
            return [];
          }

          let results = Array.from(table.values()).filter((record) =>
            matchesWhere(record, params.where)
          );

          // Apply ordering
          if (params.orderBy) {
            results = applyOrdering(results, params.orderBy);
          }

          // Apply pagination
          if (params.offset) {
            results = results.slice(params.offset);
          }
          if (params.limit) {
            results = results.slice(0, params.limit);
          }

          // Apply selection
          if (params.select) {
            results = results.map((record) => {
              const selected: any = {};
              for (const field of params.select!) {
                selected[field] = record[field];
              }
              return selected;
            });
          }

          return results.map(row => isolate(tableName, row)) as T[];
        },

        async update<T>(params: UpdateParams): Promise<T> {
          if (isUnfilteredWhere(params.where)) {
            throw new Error('update requires a non-empty where clause; use updateMany to update all rows');
          }
          const tableName = context.getModelName(params.model);
          const table = store.get(tableName);

          if (!table) {
            throw new NotFoundError(params.model, params.where);
          }

          for (const [id, record] of table.entries()) {
            if (matchesWhere(record, params.where)) {
              const updated = { ...record, ...params.data };
              pages.change(tableName, record, updated);
              table.set(id, updated);
              if (updated.id !== record.id) restoreIdKeys(table);

              if (params.select) {
                const selected: any = {};
                for (const field of params.select) {
                  selected[field] = updated[field];
                }
                return selected as T;
              }

              return isolate(tableName, updated) as T;
            }
          }

          throw new NotFoundError(params.model, params.where);
        },

        async delete(params: DeleteParams): Promise<void> {
          if (isUnfilteredWhere(params.where)) {
            throw new Error('delete requires a non-empty where clause; use deleteMany to delete all rows');
          }
          const tableName = context.getModelName(params.model);
          const table = store.get(tableName);

          if (!table) {
            return;
          }

          for (const [id, record] of table.entries()) {
            if (matchesWhere(record, params.where)) {
              pages.change(tableName, record);
              table.delete(id);
              if (typeof id !== 'symbol') restoreIdKeys(table);
              return;
            }
          }
        },

        async createMany<T>(params: CreateManyParams): Promise<T[]> {
          const results: T[] = [];
          for (const data of params.data) {
            const result = await this.create<T>({ ...params, data });
            results.push(result);
          }
          return results;
        },

        async updateMany(params: UpdateManyParams): Promise<number> {
          const tableName = context.getModelName(params.model);
          const table = store.get(tableName);

          if (!table) {
            return 0;
          }

          let count = 0;
          let idsChanged = false;
          const applied = pages.indexed(tableName) ? [] as { id: unknown; previous: any; next: any }[] : undefined;
          try {
            for (const [id, record] of table.entries()) {
              if (matchesWhere(record, params.where)) {
                const updated = { ...record, ...params.data };
                pages.change(tableName, record, updated);
                table.set(id, updated);
                applied?.push({ id, previous: record, next: updated });
                idsChanged ||= updated.id !== record.id;
                count++;
              }
            }
          } catch (error) {
            for (const { id, previous, next } of applied?.reverse() ?? []) {
              pages.change(tableName, next, previous);
              table.set(id, previous);
            }
            throw error;
          } finally {
            if (idsChanged) restoreIdKeys(table);
          }

          return count;
        },

        async deleteMany(params: DeleteManyParams): Promise<number> {
          const tableName = context.getModelName(params.model);
          const table = store.get(tableName);

          if (!table) {
            return 0;
          }

          let count = 0;
          try {
            for (const [id, record] of table.entries()) {
              if (matchesWhere(record, params.where)) {
                pages.change(tableName, record);
                table.delete(id);
                count++;
              }
            }
          } finally {
            if (count > 0) restoreIdKeys(table);
          }

          return count;
        },

        async upsert<T>(params: UpsertParams): Promise<T> {
          try {
            const existing = await this.findOne({
              model: params.model,
              where: params.where,
              namespace: params.namespace,
            });

            if (existing) {
              return await this.update({
                model: params.model,
                where: params.where,
                data: params.update,
                select: params.select,
                namespace: params.namespace,
              });
            } else {
              return await this.create({ ...params, data: params.create });
            }
          } catch (error) {
            throw error;
          }
        },

        async count(params: CountParams): Promise<number> {
          const tableName = context.getModelName(params.model);
          const table = store.get(tableName);

          if (!table) {
            return 0;
          }

          if (!params.where) {
            return table.size;
          }

          let count = 0;
          for (const record of table.values()) {
            if (matchesWhere(record, params.where)) {
              count++;
            }
          }

          return count;
        },

        async transaction<R>(
          callback: (trx: TransactionAdapter) => Promise<R>
        ): Promise<R> {
          const storeSnapshot = cloneStore();
          const schemaVersionsSnapshot = new Map(schemaVersions);
          const internalSnapshot = internalCrudState.snapshot();
          let rolledBack = false;
          const transactionAdapter = Object.assign(
            Object.fromEntries(
              Object.entries(adapter).filter(([key]) => key !== 'transaction' && key !== 'close'),
            ),
            {
              async commit() {},
              async rollback() {
                restoreStore(storeSnapshot, schemaVersionsSnapshot);
                internalCrudState.restore(internalSnapshot);
                rolledBack = true;
              },
            },
          ) as unknown as TransactionAdapter;

          try {
            return await callback(inheritAdapterCodecs(adapter, transactionAdapter));
          } catch (error) {
            if (!rolledBack) {
              restoreStore(storeSnapshot, schemaVersionsSnapshot);
              internalCrudState.restore(internalSnapshot);
            }
            throw error;
          }
        },

        async initialize(): Promise<void> {
          // Nothing to initialize for in-memory adapter
        },

        async isHealthy(): Promise<HealthStatus> {
          return {
            healthy: true,
            uptime: Date.now() - startTime,
          };
        },

        async close(): Promise<void> {
          // Clear storage on close
          store.clear();
          pages.clear();
          schemaVersions.clear();
        },

        async getSchemaVersion(namespace: string): Promise<number> {
          return schemaVersions.get(namespace) ?? 0;
        },

        async setSchemaVersion(namespace: string, version: number): Promise<void> {
          schemaVersions.set(namespace, version);
        },

        async validateSchema(_schema: TableSchema): Promise<ValidationResult> {
          // Simple validation for memory adapter
          return { valid: true };
        },
      };
    },
  });

  adapter = Object.assign(factory({
    schema: normalizeAdapterSchema(config?.adapterSchema),
  }), { internal: internalCrudState.crud });
  const queuedAdapterMethods = new Map(
    Reflect.ownKeys(adapter).map((property) => [property, Reflect.get(adapter, property)])
  );

  const transactionAwareInternal = new Proxy(internalCrudState.crud, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => enqueueOperation(() => Promise.resolve(Reflect.apply(value, target, args)));
    },
  });

  return new Proxy(adapter, {
    get(target, property, receiver) {
      if (property === 'internal') return transactionAwareInternal;

      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      if (value !== queuedAdapterMethods.get(property)) {
        return value.bind(target);
      }
      return (...args: unknown[]) => enqueueOperation(() => Promise.resolve(Reflect.apply(value, target, args)));
    },
  });
}

/**
 * Store a row under its id, or under a key that equals no id when another row
 * already uses that key.
 */
function addRow(table: Map<unknown, any>, row: Record<string, any>): void {
  table.set(table.has(row.id) ? Symbol('shared id') : row.id, row);
}

/**
 * Keep the id of every row in use as a key after rows were removed or their ids
 * changed, so that create reads the table only for an id that is in use. Rows
 * keep their order.
 */
function restoreIdKeys(table: Map<unknown, any>): void {
  for (const [key, row] of table) {
    if (key === row.id || table.has(row.id)) continue;
    const rows = [...table.values()];
    table.clear();
    for (const each of rows) addRow(table, each);
    return;
  }
}

/**
 * Whether a stored row already holds the new record's id. Only rows that both
 * have a namespace, and not the same one, can share an id.
 */
function isIdTaken(table: Map<unknown, any>, record: Record<string, any>, namespaceColumn: string | undefined): boolean {
  for (const row of table.values()) {
    if (row.id !== record.id) continue;
    if (namespaceColumn === undefined) return true;
    const namespace = Object.hasOwn(row, namespaceColumn) ? row[namespaceColumn] : undefined;
    // Like the wrapper, read an empty namespace as none
    if (typeof namespace !== 'string' || namespace === '' || namespace === record[namespaceColumn]) return true;
  }
  return false;
}

/**
 * Check if a record matches where clauses
 */
function matchesWhere(record: any, where: WhereNode[]): boolean {
  return evaluateWhere(where, (clause) => matchesClause(record[clause.field], clause));
}

/**
 * Check if a value matches a single where clause
 */
function matchesClause(value: any, clause: WhereClause): boolean {
  switch (clause.operator) {
    case 'eq_exact':
      return typeof value === 'string' && value === clause.value;
    case 'eq':
      return clause.value === null ? isNullish(value) : value === clause.value;
    case 'ne':
      return clause.value === null ? !isNullish(value) : value !== clause.value;
    case 'gt':
      return value > clause.value;
    case 'gte':
      return value >= clause.value;
    case 'lt':
      return value < clause.value;
    case 'lte':
      return value <= clause.value;
    case 'in':
      return Array.isArray(clause.value) && clause.value.includes(value);
    case 'not_in':
      return Array.isArray(clause.value) && !clause.value.includes(value);
    case 'contains':
      return (
        typeof value === 'string' &&
        typeof clause.value === 'string' &&
        value.includes(clause.value)
      );
    case 'starts_with':
      return (
        typeof value === 'string' &&
        typeof clause.value === 'string' &&
        value.startsWith(clause.value)
      );
    case 'ends_with':
      return (
        typeof value === 'string' &&
        typeof clause.value === 'string' &&
        value.endsWith(clause.value)
      );
    case 'icontains':
      return icontains(value, clause.value);
    case 'like':
    case 'ilike':
    case 'not_like':
    case 'not_ilike':
      return like(value, clause.operator, clause.value);
    case 'json_array_contains_any':
      assertJsonArrayMembershipValue(clause.field, clause.value);
      return jsonArrayContainsAny(value, clause.value);
    default:
      return false;
  }
}

/**
 * Apply ordering to results
 */
function applyOrdering(results: any[], orderBy: OrderBy[]): any[] {
  return results.sort((a, b) => {
    for (const order of orderBy) {
      const aVal = a[order.field];
      const bVal = b[order.field];

      if (order.nulls) {
        // A missing field is NULL, also when Object.prototype has a property of that name
        const aNull = !Object.hasOwn(a, order.field) || isNullish(aVal);
        const bNull = !Object.hasOwn(b, order.field) || isNullish(bVal);
        if (aNull && bNull) continue;
        if (aNull || bNull) return aNull === (order.nulls === 'first') ? -1 : 1;
      }
      if (aVal < bVal) {
        return order.direction === 'asc' ? -1 : 1;
      }
      if (aVal > bVal) {
        return order.direction === 'asc' ? 1 : -1;
      }
    }
    return 0;
  });
}

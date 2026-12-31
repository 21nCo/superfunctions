/**
 * Drizzle adapter
 *
 * Generic adapter that maps the Superfunctions Adapter interface to Drizzle ORM.
 * Reads schema from Drizzle's internal registry (db._.fullSchema).
 * Consumers must pass schema to drizzle() constructor.
 */

import * as drizzleOrm from 'drizzle-orm';
import { DrizzleD1Database } from 'drizzle-orm/d1';
import { PgTable } from 'drizzle-orm/pg-core';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type {
  Adapter,
  TransactionAdapter,
  AdapterContext,
  AdapterSchemaInput,
  AdapterImplementation,
  AdapterFactoryOptions,
  CreateParams,
  CreateManyParams,
  FindOneParams,
  FindManyParams,
  UpdateParams,
  UpdateManyParams,
  DeleteParams,
  DeleteManyParams,
  UpsertParams,
  CountParams,
  WhereClause,
  WhereNode,
  OrderBy,
} from '../../adapter/types.js';
import { getDeleteReturningScopes } from '../../adapter/delete-returning-scope.js';
import { isOrdinaryPostgresIdentifier, isPostgresSystemColumn } from '../postgres-identifiers.js';
import { createPostgresRelatedPage } from '../related-page-sql.js';
import { hasRelatedPageIndexes, unsupportedRelatedPage } from '../../adapter/related-page.js';
import { exactTextSql } from '../exact-text-sql.js';
import { assertD1IcontainsValue, escapeLikeWildcards, icontainsSql } from '../icontains-sql.js';
import { createAdapterFactory, wrapDeleteManyReturning } from '../../adapter/factory.js';
import { MATCHES_NOTHING, storedFormError } from '../../adapter/icontains.js';
import { assertNoWhereGroups, isUnfilteredWhere, isWhereGroup, mapWhereClauses } from '../../adapter/where-groups.js';
import { NotFoundError, OperationNotSupportedError } from '../../adapter/errors.js';
import { assertJsonArrayMembershipValue, JSON_ARRAY_CONTAINS_ANY, postgresTextArrayLiteral } from '../../adapter/json-array-membership.js';
import { createDrizzleInternalCrud, createDrizzlePostgresTupleReader, createDrizzleRawSql } from './internal.js';
import { inheritAdapterCodecs, normalizeAdapterSchema } from '../../adapter/schema-codecs.js';
import { normalizeInternalResultCount } from '../internal-utils.js';
import { postgresIsolationLevels, runPostgresTransaction } from '../postgres-transaction.js';
import { hasNodePgPool, withNodePgTransaction } from './postgres.js';
import { createSqliteModelInspector, isIdentifier } from '../sqlite-inspection.js';

export { postgresTransaction, PostgresTransactionUnavailableError, type BoundPostgres } from './postgres.js';
export { CommitOutcomeUnknownError } from '../postgres-transaction.js';

export type DrizzleDialect = 'postgres' | 'mysql' | 'sqlite';

function isRenderableSqliteIdentifier(value: unknown): boolean {
  // Drizzle wraps identifiers in quotes without escaping embedded quotes.
  return isIdentifier(value) && !value.includes('"');
}

export interface DrizzleAdapterConfig {
  db: any; // Drizzle database instance
  dialect: DrizzleDialect;
  /** Identify a CockroachDB connection, where related paging is unavailable. */
  relatedPageDialect?: 'cockroachdb';
  // Upsert conflict targets by model. If string[], will be used as composite key.
  upsertKeys?: Record<string, string | string[]>;
  // Optional Drizzle table for schema version tracking; if omitted, schema version methods will be no-ops.
  schemaVersionsTable?: any;
  /**
   * @deprecated Function authors should wrap incoming adapters with
   * `wrapWithSchema(adapter, getSchema(...))` inside their create/init function.
   * This option remains for compatibility and app-level direct adapter usage.
   */
  adapterSchema?: AdapterSchemaInput;
  namespace?: AdapterFactoryOptions['config']['namespace'];
  debug?: boolean;
}

function loadDrizzleOps(): typeof import('drizzle-orm') {
  return drizzleOrm;
}

function unwrapQueryError(error: unknown): unknown {
  // DrizzleQueryError can come from a different or minified copy of Drizzle.
  if (typeof error === 'object' && error !== null
    && 'query' in error && typeof error.query === 'string'
    && 'params' in error && Array.isArray(error.params)
    && 'message' in error && typeof error.message === 'string'
    && error.message.startsWith(`Failed query: ${error.query}\nparams: `)
    && 'cause' in error) {
    return error.cause;
  }
  return error;
}

/**
 * Whether a column's values can be strings. SQLite stores `text({ mode: 'json' })`
 * as text, so only the Drizzle type tells it apart. A custom type can decode
 * stored text to anything, so `icontains` refuses it before this check.
 */
function holdsText(column: { dataType?: string }): boolean {
  return /^string\b/.test(column.dataType ?? 'string');
}

function buildWhere(
  drizzleOps: typeof import('drizzle-orm'),
  tbl: any,
  where: WhereNode[] | undefined,
  platform: DrizzleDialect | 'd1',
  requireBoundValues = false,
) {
  const dialect = platform === 'd1' ? 'sqlite' : platform;
  if (!where || where.length === 0) return undefined;
  const { and, or, not, eq, ne, gt, gte, lt, lte, inArray, isNull, isNotNull, sql } = drizzleOps;
  const compileClause = (clause: WhereClause) => {
    const col = tbl[clause.field];
    const op = clause.operator;
    const val = clause.value as any;
    // Inherit from the column so Drizzle keeps its parameter type hints.
    const encoder = requireBoundValues ? Object.create(col, {
      mapToDriverValue: {
        value(input: unknown) {
          const mapped = col.mapToDriverValue(input);
          if (drizzleOps.isSQLWrapper(mapped)) {
            throw new Error('Drizzle DELETE RETURNING requires predicate codecs to produce bound values');
          }
          return mapped;
        },
      },
    }) : undefined;
    const bind = (value: unknown) => encoder ? sql.param(value, encoder) : value;

    switch (op) {
      case 'eq_exact':
        return exactTextSql(sql, dialect, col, val);
      case 'eq':
        if (val === null) {
          return isNull(col);
        }
        return eq(col, bind(val));
      case 'ne':
        if (val === null) {
          return isNotNull(col);
        }
        return ne(col, bind(val));
      case 'gt':
        return gt(col, bind(val));
      case 'gte':
        return gte(col, bind(val));
      case 'lt':
        return lt(col, bind(val));
      case 'lte':
        return lte(col, bind(val));
      case 'in':
        return inArray(col, (Array.isArray(val) ? val : [val]).map(bind));
      case 'not_in':
        return not(inArray(col, (Array.isArray(val) ? val : [val]).map(bind)));
      case 'contains':
        return sql`${col} LIKE ${'%' + escapeLikeWildcards(String(val)) + '%'} ESCAPE '!'`;
      case 'starts_with':
        return sql`${col} LIKE ${escapeLikeWildcards(String(val)) + '%'} ESCAPE '!'`;
      case 'ends_with':
        return sql`${col} LIKE ${'%' + escapeLikeWildcards(String(val))} ESCAPE '!'`;
      case 'icontains': {
        if (/^custom\b/.test(col.dataType ?? '') && val !== MATCHES_NOTHING) {
          throw storedFormError(clause.field, 'a Drizzle custom type can encode it');
        }
        const text = holdsText(col) ? val : MATCHES_NOTHING;
        if (platform === 'd1') assertD1IcontainsValue(clause.field, text);
        return icontainsSql(sql, dialect, col, text);
      }
      case 'json_array_contains_any':
        if (dialect !== 'postgres') throw new OperationNotSupportedError(JSON_ARRAY_CONTAINS_ANY, 'drizzle');
        assertJsonArrayMembershipValue(clause.field, val);
        // `?|` is served by a GIN jsonb_ops index; the type guard excludes object keys and top-level strings.
        // One array-literal parameter, cast to text[], so no driver expands or re-encodes the list.
        return sql`(jsonb_typeof(${col}) = 'array' and ${col} ?| ${postgresTextArrayLiteral(val)}::text[])`;
      default:
        throw new Error(`Unsupported operator: ${op}`);
    }
  };
  // The factory has already checked group shapes and limits.
  const compile = (node: WhereNode): drizzleOrm.SQL => {
    if (!isWhereGroup(node)) return compileClause(node);
    const members = node.clauses.map(compile);
    if (node.group === 'or') return or(...members) ?? sql`1 = 0`;
    const joined = and(...members) ?? sql`1 = 1`;
    // Drizzle's `not` adds no parentheses of its own.
    return node.group === 'not' ? not(sql`(${joined})`) : joined;
  };
  const parts = where.map(compile);

  // Combine using connectors (default AND)
  if (parts.length === 0) return undefined;
  if (parts.length === 1) return parts[0];
  let combined: any = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const node = where[i];
    // A group always joins with AND.
    const connector = isWhereGroup(node) ? 'AND' : node.connector ?? 'AND';
    combined = connector === 'OR' ? or(combined, parts[i]) : and(combined, parts[i]);
  }
  return combined;
}

/** Copy the values a caller can change in place. Drizzle SQL, custom type objects and Date subclasses stay as they are. */
function copyFilterValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyFilterValue);
  // A copy of a subclass would lose the methods a column codec may call.
  if (value instanceof Date) return Object.getPrototypeOf(value) === Date.prototype ? new Date(value) : value;
  // Buffer.prototype.slice would share the memory.
  if (value instanceof Uint8Array) return Uint8Array.prototype.slice.call(value);
  if (value instanceof DataView) return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  return value;
}

/** Copy a filter, so that a change the caller makes while a statement runs cannot reach a later read or an error. */
function copyFilter<T extends WhereNode>(where: T[]): T[] {
  return mapWhereClauses(where, (clause) => ({ ...clause, value: copyFilterValue(clause.value) })) as T[];
}

function buildOrder(
  drizzleOps: typeof import('drizzle-orm'),
  tbl: any,
  orderBy: OrderBy[] | undefined,
  dialect: DrizzleDialect,
) {
  if (!orderBy || orderBy.length === 0) return undefined;
  const { asc, desc, sql } = drizzleOps;
  return orderBy.flatMap((o) => {
    const col = tbl[o.field];
    const order = o.direction === 'desc' ? desc(col) : asc(col);
    if (!o.nulls) return [order];
    if (dialect === 'mysql') {
      // MySQL has no NULLS FIRST or NULLS LAST; ISNULL is 1 for NULL and 0 otherwise.
      const isNull = sql`isnull(${col})`;
      return [o.nulls === 'first' ? desc(isNull) : asc(isNull), order];
    }
    return [o.nulls === 'first' ? sql`${order} nulls first` : sql`${order} nulls last`];
  });
}

export function drizzleAdapter(config: DrizzleAdapterConfig): Adapter {
  if (!config?.db) throw new Error('drizzleAdapter: config.db is required');
  const { db, dialect, schemaVersionsTable } = config;
  const drizzleOps = loadDrizzleOps();
  const rawSql = createDrizzleRawSql(db, dialect, drizzleOps.sql);
  // A withReplicas connection is a plain object; its primary keeps the driver's class.
  const sqlitePlatform = dialect === 'sqlite' && drizzleOps.is(db.$primary ?? db, DrizzleD1Database) ? 'd1' : 'sqlite';
  const nativePostgres = dialect === 'postgres' && !config.relatedPageDialect && hasNodePgPool(db);

  const createImpl = (ctx: AdapterContext): AdapterImplementation => {
    // withReplicas routes reads and writes to different SQLite connections.
    const canInspectSqlite = dialect === 'sqlite' && !db.$primary;
    const platform = sqlitePlatform === 'd1' ? 'd1' : dialect;

    const resolveTable = (model: string, connection = db) => {
      // Read schema from Drizzle's internal registry
      const schema = connection._.fullSchema;

      if (!schema) {
        throw new Error(
          'drizzleAdapter: No schema found in Drizzle instance.\n' +
          'You must pass schema to drizzle() constructor: drizzle(client, { schema })\n' +
          'Run "superfunctions generate-schema" to generate schema file'
        );
      }

      const modelName = ctx.getModelName(model);
      const tbl = schema[modelName];

      if (!tbl) {
        throw new Error(
          `Drizzle adapter: no table mapping for model "${model}" (resolved to "${modelName}").\n` +
          `Available tables: ${Object.keys(schema).join(', ')}\n` +
          `Did you forget to include this library's schema when calling drizzle()?`
        );
      }

      return tbl;
    };

    const buildDeleteMany = (connection: typeof db, { model, where }: DeleteManyParams) => {
      const table = resolveTable(model, connection);
      const condition = buildWhere(drizzleOps, table, where, platform);
      return connection.delete(table).where(condition);
    };

    const pageDialect = config.relatedPageDialect ?? dialect;
    const canPagePostgres = pageDialect === 'postgres' && !db.$primary
      && typeof db.session?.prepareQuery === 'function' && typeof db.dialect?.sqlToQuery === 'function';
    const relatedPage = canPagePostgres
      ? hasRelatedPageIndexes(ctx.schema) && createPostgresRelatedPage(
        createDrizzlePostgresTupleReader(db, drizzleOps.sql), ctx.schema, (model, fields) => {
          const table = resolveTable(model);
          if (!drizzleOps.is(table, PgTable) || Reflect.get(table, Symbol.for('drizzle:IsAlias'))) {
            throw new OperationNotSupportedError('findRelatedPage requires a physical PostgreSQL table mapping', 'drizzle');
          }
          const columns = drizzleOps.getTableColumns(table);
          return {
            table: drizzleOps.getTableName(table),
            schema: Reflect.get(table, Symbol.for('drizzle:Schema')),
            fields: Object.fromEntries(fields.map(field => {
              if (!Object.hasOwn(columns, field)) throw new TypeError(`No Drizzle column for field "${field}"`);
              const column = columns[field];
              const integerBoolean = ctx.schema[model].fields[field].booleanStorageType === 'integer';
              return [field, {
                column: db.dialect?.casing?.getColumnCasing(column) ?? column.name,
                integerStorage: /^(smallint|integer|bigint|smallserial|serial|bigserial)$/.test(column.getSQLType()),
                integerDriverText: ['PgBigInt53', 'PgBigSerial53'].includes(column.columnType),
                encode: (value: string | number | boolean) =>
                  column.mapToDriverValue(integerBoolean && typeof value === 'boolean' ? Number(value) : value),
                decode: column.mapFromDriverValue.bind(column),
              }];
            })),
          };
        },
      )
      : unsupportedRelatedPage(`drizzle/${pageDialect}`);

    return {
      ...relatedPage,
      inspectSqliteModel: canInspectSqlite ? createSqliteModelInspector(rawSql, ({ model, fields }) => {
        const table = resolveTable(model);
        if (!drizzleOps.is(table, SQLiteTable) || Reflect.get(table, Symbol.for('drizzle:IsAlias'))) {
          throw new Error('SQLite inspection requires a Drizzle SQLite table');
        }
        const columnNames = Object.fromEntries(Object.entries(drizzleOps.getTableColumns(table)).map(([field, column]) =>
          [field, db.dialect?.casing?.getColumnCasing(column) ?? column.name]));
        const tableName = drizzleOps.getTableName(table);
        const schema = Reflect.get(table, Symbol.for('drizzle:Schema'));
        if (!isRenderableSqliteIdentifier(tableName) || (schema !== undefined && !isRenderableSqliteIdentifier(schema)) ||
          !Object.values(columnNames).every(isRenderableSqliteIdentifier)) {
          throw new Error('Drizzle SQLite cannot render an empty identifier or one containing a NUL or double quote');
        }
        const columns = Object.fromEntries(fields.map((field) => {
          if (!Object.hasOwn(columnNames, field)) throw new Error(`No Drizzle column for field "${field}"`);
          return [field, columnNames[field]];
        }));
        return { table: tableName, schema, columns };
      }, sqlitePlatform) : undefined,

      async create<T = any>({ model, data, select }: CreateParams): Promise<T> {
        const tbl = resolveTable(model);
        const q = db.insert(tbl).values(data as any);
        if (dialect === 'mysql') {
          await q.execute();
          // MySQL has no returning; fetch the inserted row if selection present
          if (select && select.length > 0) {
            // Use the id field (primary key) for re-selection
            const id = (data as any)['id'];
            if (!id) {
              throw new Error(
                'Drizzle adapter: MySQL create with select requires "id" field in data for re-selection. ' +
                'Ensure the id is generated before calling create().'
              );
            }
            const where = [{ field: 'id', operator: 'eq' as const, value: id }];
            const row = await this.findOne<T>({ model, where, select });
            return row as T;
          }
          return data as T;
        } else {
          const returning = select && select.length > 0 ? Object.fromEntries(select.map((k) => [k, (tbl as any)[k]])) : undefined;
          const res = await (returning ? q.returning(returning as any) : q.returning()).execute();
          return (res?.[0] ?? (data as any)) as T;
        }
      },

      async createMany<T = any>({ model, data }: CreateManyParams): Promise<T[]> {
        const tbl = resolveTable(model);
        const q = db.insert(tbl).values(data as any[]);
        if (dialect === 'mysql') {
          await q.execute();
          return data as T[]; // no returning
        } else {
          const res = await q.returning().execute();
          return (res ?? data) as T[];
        }
      },

      async findOne<T = any>({ model, where, select }: FindOneParams): Promise<T | null> {
        const tbl = resolveTable(model);
        const selection = select && select.length > 0 ? Object.fromEntries(select.map((k) => [k, (tbl as any)[k]])) : undefined;
        const q = db.select(selection as any).from(tbl);
        const cond = buildWhere(drizzleOps, tbl, where, platform);
        const rows = await q.where(cond).limit(1).execute();
        return rows?.[0] ?? null;
      },

      async findMany<T = any>({ model, where, select, orderBy, limit, offset }: FindManyParams): Promise<T[]> {
        const tbl = resolveTable(model);
        const selection = select && select.length > 0 ? Object.fromEntries(select.map((k) => [k, (tbl as any)[k]])) : undefined;
        let q = db.select(selection as any).from(tbl);
        const cond = buildWhere(drizzleOps, tbl, where, platform);
        if (cond) q = q.where(cond) as any;
        const order = buildOrder(drizzleOps, tbl, orderBy, dialect);
        if (order && order.length > 0) q = q.orderBy(...order) as any;
        if (typeof limit === 'number') q = q.limit(limit) as any;
        if (typeof offset === 'number') q = q.offset(offset) as any;
        const rows = await q.execute();
        return rows as T[];
      },

      async update<T = any>({ model, where: callerWhere, data, select }: UpdateParams): Promise<T> {
        assertNoWhereGroups(callerWhere, 'drizzle');
        const tbl = resolveTable(model);
        if (!callerWhere || callerWhere.length === 0) {
          throw new Error('update requires a non-empty where clause; use updateMany to update all rows');
        }
        // The caller can change its list while the write runs. The write, the read-back and the error use this copy.
        const where = copyFilter(callerWhere);
        const cond = buildWhere(drizzleOps, tbl, where, platform);
        const q = db.update(tbl).set(data as any).where(cond);
        if (dialect === 'mysql') {
          await q.execute();
          const row = await this.findOne<T>({ model, where, select });
          if (!row) throw new NotFoundError(model, where);
          return row;
        } else {
          const returning = select && select.length > 0 ? Object.fromEntries(select.map((k) => [k, (tbl as any)[k]])) : undefined;
          const res = await (returning ? q.returning(returning as any) : q.returning()).execute();
          const row = Array.isArray(res) ? res[0] : (res as any);
          if (!row) throw new NotFoundError(model, where);
          return row as T;
        }
      },

      async updateMany({ model, where, data }: UpdateManyParams): Promise<number> {
        const tbl = resolveTable(model);
        const cond = buildWhere(drizzleOps, tbl, where, platform);
        const q = db.update(tbl).set(data as any).where(cond);
        const result = await q.execute();
        // drizzle returns driver-dependent result; for better-sqlite3 it's { changes: N, lastInsertRowid: X }
        return normalizeInternalResultCount(result);
      },

      async delete({ model, where }: DeleteParams): Promise<void> {
        const tbl = resolveTable(model);
        if (isUnfilteredWhere(where)) {
          throw new Error('delete requires a non-empty where clause; use deleteMany to delete all rows');
        }
        const cond = buildWhere(drizzleOps, tbl, where, platform);
        const query = db.delete(tbl).where(cond);
        await (where.some(isWhereGroup) ? query.limit(1) : query).execute();
      },

      async deleteMany(params: DeleteManyParams): Promise<number> {
        const res = await buildDeleteMany(db, params).execute();
        return normalizeInternalResultCount(res);
      },

      async upsert<T = any>({ model, where: callerWhere, create, update, select, conflictTarget }: UpsertParams): Promise<T> {
        // The conflict target comes from plain clauses, and a conflict update ignores the filter.
        assertNoWhereGroups(callerWhere, 'drizzle');
        const tbl = resolveTable(model);
        if (!callerWhere || callerWhere.length === 0) {
          throw new Error('upsert requires a non-empty where clause targeting unique columns');
        }
        // The caller can change its list while the insert runs. The conflict target and every read use this copy.
        const where = copyFilter(callerWhere);

        // Determine conflict target: explicit param > config > derived from where
        let target: string | string[] | undefined =
          conflictTarget ?? config.upsertKeys?.[model];
        if (!target) {
          // derive from where fields
          target = where.length === 1 ? where[0].field : where.map((w) => w.field);
        }

        const hasUpdate = update && Object.keys(update).length > 0;
        const targetFields = Array.isArray(target) ? target : [target];
        const stableWhere = targetFields
          .map((field) => {
            const fromCreate = (create as any)[field];
            if (fromCreate !== undefined) {
              return { field, operator: 'eq' as const, value: fromCreate };
            }

            const fromWhere = where.find((clause) => clause.field === field && clause.operator === 'eq');
            return fromWhere
              ? { field, operator: 'eq' as const, value: fromWhere.value }
              : null;
          })
          .filter((clause): clause is { field: string; operator: 'eq'; value: unknown } => clause !== null);
        const reselectWhere = stableWhere.length === targetFields.length ? stableWhere : where;

        if (config.dialect === 'mysql') {
          const insertQuery = db.insert(tbl).values(create as any);

          try {
            if (hasUpdate) {
              await insertQuery.onDuplicateKeyUpdate({ set: update as any }).execute();
            } else {
              await insertQuery.execute();
            }
          } catch (error: any) {
            if (hasUpdate || error?.code !== 'ER_DUP_ENTRY') {
              throw error;
            }
          }

          const row = await this.findOne<T>({
            model,
            where: reselectWhere,
            select,
          });

          if (row) {
            return row;
          }

          throw new Error('Upsert failed to return a row');
        } else {
          const keys = Array.isArray(target) ? target.map((k) => (tbl as any)[k]) : [(tbl as any)[target as string]];
          const returning = select && select.length > 0 ? Object.fromEntries(select.map((k) => [k, (tbl as any)[k]])) : undefined;
          const q = hasUpdate
            ? db.insert(tbl).values(create as any)
                .onConflictDoUpdate({ target: keys as any, set: update as any })
            : db.insert(tbl).values(create as any)
                .onConflictDoNothing({ target: keys as any });
          const res = await (returning ? q.returning(returning as any) : q.returning()).execute();
          // onConflictDoNothing returns empty array when conflict occurs; fall back to findOne
          if ((!res || (Array.isArray(res) && res.length === 0)) && !hasUpdate) {
            const row = await this.findOne<T>({ model, where, select });
            return row as T;
          }
          return (Array.isArray(res) ? res[0] : (res as any)) as T;
        }
      },

      async count({ model, where }: CountParams): Promise<number> {
        const tbl = resolveTable(model);
        const { sql } = drizzleOps;
        const cond = buildWhere(drizzleOps, tbl, where, platform);
        const rows = await db
          .select({ value: sql<number>`count(*)`.as('value') })
          .from(tbl)
          .where(cond)
          .execute();
        const v = rows?.[0]?.value;
        return typeof v === 'number' ? v : Number(v ?? 0);
      },

      async transaction<R>(fn: (trx: TransactionAdapter) => Promise<R>, options?: Parameters<Adapter["transaction"]>[1]): Promise<R> {
        if (dialect === 'sqlite') {
          throw new OperationNotSupportedError('transaction', 'DrizzleAdapter (SQLite async transactions)');
        }
        if (dialect === 'mysql' && options?.isolationLevel) {
          throw new OperationNotSupportedError(
            'transaction isolation',
            'DrizzleAdapter (MySQL configurable isolation)'
          );
        }

        const createTransaction = (trx: any): TransactionAdapter => {
          const child = drizzleAdapter({ ...config, db: trx });
          if (nativePostgres) child.capabilities.transactions.postgresTransaction = true;
          const txAdapter: any = {
            ...child,
            ...(dialect === 'postgres' && {
              deleteManyReturning: wrapDeleteManyReturning(ctx, (params) => {
                const table = resolveTable(params.model, trx);
                if (!drizzleOps.is(table, PgTable) || Reflect.get(table, Symbol.for('drizzle:IsAlias'))) {
                  throw new Error('Drizzle DELETE RETURNING requires one plain PostgreSQL table without aliases');
                }
                const columns = drizzleOps.getTableColumns(table);
                const names = Object.entries(columns).map(([key, column]) =>
                  [key, trx.dialect.casing.getColumnCasing(column)] as const);
                const schema = Reflect.get(table, Symbol.for('drizzle:Schema'));
                if (!isOrdinaryPostgresIdentifier(drizzleOps.getTableName(table))
                  || (schema !== undefined && !isOrdinaryPostgresIdentifier(schema))
                  || !names.length || names.some(([key, name]) => !isOrdinaryPostgresIdentifier(key)
                    || !isOrdinaryPostgresIdentifier(name)) || new Set(names.map(([, name]) => name)).size !== names.length) {
                  throw new Error('Drizzle DELETE RETURNING requires ordinary identifiers and distinct returned columns');
                }
                const scopes = getDeleteReturningScopes(params);
                if (scopes.some(({ columnName }) => !Object.hasOwn(columns, columnName)
                  || isPostgresSystemColumn(trx.dialect.casing.getColumnCasing(columns[columnName])))) {
                  throw new Error('Drizzle DELETE RETURNING cannot verify the namespace column');
                }
                // Namespace values are never returned, so they are not selected or decoded.
                const returned = Object.fromEntries(Object.entries(columns)
                  .filter(([key]) => !scopes.some(({ columnName }) => columnName === key)));
                if (!Object.keys(returned).length) {
                  throw new Error('Drizzle DELETE RETURNING requires a returned column besides the namespace');
                }
                const where: WhereNode[] | undefined = params.where;
                assertNoWhereGroups(where, 'drizzle');
                for (const { field, value } of where ?? []) {
                  const values = Array.isArray(value) ? value : [value];
                  if (!Object.hasOwn(columns, field) || values.some(drizzleOps.isSQLWrapper)) {
                    throw new Error('Drizzle DELETE RETURNING cannot verify the predicate uses plain columns and bound values');
                  }
                }
                const condition = buildWhere(drizzleOps, table, where, dialect, true);
                return trx.delete(table).where(condition).returning(returned).execute();
              }),
            }),
            transaction: async () => {
              throw new OperationNotSupportedError('transaction', 'DrizzleAdapter (nested transaction)');
            },
            close: async () => { },
            commit: async () => { },
            rollback: async () => { },
          };
          return inheritAdapterCodecs(child, txAdapter);
        };
        const execute = (): Promise<R> => nativePostgres
          ? withNodePgTransaction(db, createTransaction, fn, options)
          : db.transaction((trx: any) => fn(createTransaction(trx)),
            options ? { isolationLevel: options.isolationLevel.replaceAll('_', ' ') } : undefined);
        return dialect === 'postgres'
          ? runPostgresTransaction(execute, unwrapQueryError)
          : execute();
      },

      async initialize(): Promise<void> { return; },

      async isHealthy() {
        return { healthy: true, uptime: 0 };
      },

      async close(): Promise<void> { return; },

      async getSchemaVersion(namespace: string): Promise<number> {
        if (!schemaVersionsTable) return 0;
        const rows = await db
          .select({ version: (schemaVersionsTable as any).version })
          .from(schemaVersionsTable)
          .where(drizzleOps.eq((schemaVersionsTable as any).namespace, namespace))
          .limit(1)
          .execute();
        return rows?.[0]?.version ?? 0;
      },

      async setSchemaVersion(namespace: string, version: number): Promise<void> {
        if (!schemaVersionsTable) throw new OperationNotSupportedError('setSchemaVersion', 'DrizzleAdapter (schemaVersionsTable not configured)');

        const now = new Date().toISOString();
        const data = { namespace, version, appliedAt: now };

        if (dialect === 'mysql') {
          // MySQL: use onDuplicateKeyUpdate for atomic upsert
          await db
            .insert(schemaVersionsTable)
            .values(data)
            .onDuplicateKeyUpdate({ set: { version, appliedAt: now } })
            .execute();
        } else {
          // Postgres/SQLite: use onConflictDoUpdate for atomic upsert
          await db
            .insert(schemaVersionsTable)
            .values(data)
            .onConflictDoUpdate({
              target: [(schemaVersionsTable as any).namespace],
              set: { version, appliedAt: now }
            })
            .execute();
        }
      },

      async validateSchema(): Promise<{ valid: boolean; errors?: string[] }> {
        // Drizzle is strongly typed; runtime validation is out-of-scope here
        return { valid: true };
      },
    };
  };

  const factory = createAdapterFactory({
    config: {
      adapterId: 'drizzle',
      adapterName: 'Drizzle Adapter',
      debug: config.debug ?? false,
      namespace: config.namespace,
      capabilities: {
        types: { json: true, dates: true, booleans: true, bigint: true, uuid: true, enum: true },
        operations: { batch: true, upsert: true, streaming: false, fulltext: true, returning: config.dialect !== 'mysql', strictUpdateNotFound: true, exactStringEquality: config.dialect !== 'mysql', jsonArrayMembership: config.dialect === 'postgres', caseInsensitiveContains: true, whereGroups: sqlitePlatform !== 'd1', orderNullPlacement: true },
        transactions: {
          supported: config.dialect !== 'sqlite',
          nested: false,
          configurableIsolation: config.dialect === 'postgres',
          isolation: config.dialect === 'postgres' ? [...postgresIsolationLevels] : undefined,
          postgresTransaction: nativePostgres,
        },
        performance: { supportsJoins: true, supportsPreparedStatements: true },
        schema: { migrations: false, constraints: true, indexes: true },
        advanced: { customIdGeneration: false, numericIds: true, schemaNamespaces: true, customTypes: true },
      },
    },
    adapter: createImpl,
  });

  const adapter = factory({
    schema: normalizeAdapterSchema(config.adapterSchema),
  });
  const internalCrud = createDrizzleInternalCrud(config.db, config.dialect, drizzleOps.sql);
  const { update, delete: deleteOne, upsert } = adapter;
  return Object.assign(adapter, {
    internal: internalCrud,
    rawSql,
    // Refuse unsupported single-row writes before the factory validates group limits.
    async update<T = any>(params: UpdateParams): Promise<T> {
      if (params.where?.some(isWhereGroup)) {
        throw new OperationNotSupportedError('update with where groups', 'drizzle');
      }
      return update<T>(params);
    },
    async delete(params: DeleteParams): Promise<void> {
      if (config.dialect !== 'mysql' && params.where?.some(isWhereGroup)) {
        throw new OperationNotSupportedError('delete with where groups', 'drizzle');
      }
      return deleteOne(params);
    },
    async upsert<T = any>(params: UpsertParams): Promise<T> {
      // Before the factory checks the limits, so that every group gets the same error.
      assertNoWhereGroups(params.where, 'drizzle');
      return upsert<T>(params);
    },
  });
}

/**
 * Drizzle adapter
 *
 * Generic adapter that maps the Superfunctions Adapter interface to Drizzle ORM.
 * Reads schema from Drizzle's internal registry (db._.fullSchema).
 * Consumers must pass schema to drizzle() constructor.
 */

import * as drizzleOrm from 'drizzle-orm';
import { DrizzleD1Database } from 'drizzle-orm/d1';
import { getTableConfig as getMysqlTableConfig } from 'drizzle-orm/mysql-core';
import { MySqlRemoteSession } from 'drizzle-orm/mysql-proxy';
import { getTableConfig as getPgTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { getTableConfig as getSqliteTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import type {
  Adapter,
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
import { assertNoWhereGroups, isUnfilteredWhere, isWhereGroup } from '../../adapter/where-groups.js';
import { NotFoundError, OperationNotSupportedError, QueryFailedError, SchemaValidationError } from '../../adapter/errors.js';
import { assertJsonArrayMembershipValue, JSON_ARRAY_CONTAINS_ANY, postgresTextArrayLiteral } from '../../adapter/json-array-membership.js';
import { createDrizzleInternalCrud, createDrizzlePostgresTupleReader, createDrizzleRawSql } from './internal.js';
import { inheritAdapterCodecs, normalizeAdapterSchema } from '../../adapter/schema-codecs.js';
import { normalizeInternalResultCount } from '../internal-utils.js';
import { postgresIsolationLevels, runPostgresTransaction } from '../postgres-transaction.js';
import { createSqliteModelInspector, isIdentifier } from '../sqlite-inspection.js';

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

/** Cloudflare D1 refuses a statement that binds more values than this. */
const D1_MAX_BOUND_VALUES = 100;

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

/** A condition and how many clauses it holds. */
interface Compiled { condition: drizzleOrm.SQL; size: number }

/**
 * Join conditions in halves of about the same number of clauses, in their order. SQLite nests a chain once per
 * member, and D1 allows a depth of 100, where a subquery counts twice. This keeps the largest tree of groups far below.
 */
function joinEvenly(join: typeof drizzleOrm.and, members: Compiled[]): Compiled {
  if (members.length === 1) return members[0];
  const total = members.reduce((sum, { size }) => sum + size, 0);
  let split = 1;
  let before = members[0].size;
  // Move the split on while that brings the two sides closer together.
  while (split < members.length - 1 && Math.abs(total - 2 * (before + members[split].size)) < Math.abs(total - 2 * before)) {
    before += members[split].size;
    split += 1;
  }
  const halves = [members.slice(0, split), members.slice(split)].map((half) => joinEvenly(join, half).condition);
  return { condition: join(...halves)!, size: total };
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
  const compile = (node: WhereNode): Compiled => {
    if (!isWhereGroup(node)) return { condition: compileClause(node), size: 1 };
    const members = node.clauses.map(compile);
    const empty = { condition: node.group === 'or' ? sql`1 = 0` : sql`1 = 1`, size: 1 };
    const joined = members.length > 0 ? joinEvenly(node.group === 'or' ? or : and, members) : empty;
    // Drizzle's `not` adds no parentheses of its own.
    return node.group === 'not' ? { ...joined, condition: not(sql`(${joined.condition})`) } : joined;
  };
  const parts = where.map((node) => compile(node).condition);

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

function buildOrder(
  drizzleOps: typeof import('drizzle-orm'),
  tbl: any,
  orderBy: OrderBy[] | undefined,
) {
  if (!orderBy || orderBy.length === 0) return undefined;
  const { asc, desc } = drizzleOps;
  return orderBy.map((o) => {
    const col = tbl[o.field];
    return o.direction === 'desc' ? desc(col) : asc(col);
  });
}

export function drizzleAdapter(config: DrizzleAdapterConfig): Adapter {
  if (!config?.db) throw new Error('drizzleAdapter: config.db is required');
  const drizzleOps = loadDrizzleOps();
  const rawSql = createDrizzleRawSql(config.db, config.dialect, drizzleOps.sql);

  const createImpl = (ctx: AdapterContext): AdapterImplementation => {
    const { db, dialect, schemaVersionsTable } = config;
    // withReplicas routes reads and writes to different SQLite connections.
    const canInspectSqlite = dialect === 'sqlite' && !db.$primary;
    // A withReplicas connection is a plain object; its primary keeps the driver's class.
    const sqlitePlatform = dialect === 'sqlite' && drizzleOps.is(db.$primary ?? db, DrizzleD1Database) ? 'd1' : 'sqlite';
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

    /** Report a grouped statement that D1 would refuse, before it runs. A flat list keeps D1's own error. */
    const checkBinds = <Q extends { toSQL(): { params: unknown[] } }>(query: Q, where: WhereNode[] | undefined): Q => {
      if (platform === 'd1' && where?.some(isWhereGroup)) {
        const { length } = query.toSQL().params;
        if (length > D1_MAX_BOUND_VALUES) {
          const problem = `A statement with where groups binds ${length} values, but D1 allows at most ${D1_MAX_BOUND_VALUES}`;
          throw new SchemaValidationError(problem, [problem]);
        }
      }
      return query;
    };

    /** Columns by field name that identify one row: the primary key, or else a unique key without nullable columns. */
    const keyColumns = (table: any): Record<string, any> | undefined => {
      const { primaryKeys, uniqueConstraints, indexes } = drizzleOps.is(table, PgTable) ? getPgTableConfig(table)
        : drizzleOps.is(table, SQLiteTable) ? { ...getSqliteTableConfig(table), indexes: [] } : getMysqlTableConfig(table);
      const columns = Object.entries(drizzleOps.getTableColumns(table) as Record<string, any>);
      const named = (names: Array<string | undefined>) => columns.filter(([, { name }]) => names.includes(name));
      const primary = columns.filter(([, column]) => column.primary);
      if (primary.length > 0) return Object.fromEntries(primary);
      if (primaryKeys.length > 0) return Object.fromEntries(named(primaryKeys[0].columns.map(({ name }) => name)));
      const uniqueKeys = [
        ...columns.filter(([, column]) => column.isUnique).map(([, { name }]) => [name]),
        ...uniqueConstraints.map((constraint) => constraint.columns.map(({ name }) => name)),
        // A partial index leaves rows out, and an expression has no column to compare.
        ...indexes.filter(({ config: index }) => index.unique && !('where' in index && index.where))
          .map(({ config: index }) => index.columns.map((column) => 'name' in column ? column.name : undefined)),
      ];
      const key = uniqueKeys.find((names) => {
        const found = named(names);
        return found.length === names.length && found.every(([, column]) => column.notNull);
      });
      return key && Object.fromEntries(named(key));
    };

    /** Change one row that matches a grouped filter, in one PostgreSQL or SQLite statement that returns the row. */
    const writeOneRow = async (table: any, where: WhereNode[], operation: 'update' | 'delete',
      write: (condition: drizzleOrm.SQL) => any): Promise<any[]> => {
      const { sql } = drizzleOps;
      const matching = buildWhere(drizzleOps, table, where, platform)!;
      const nameOf = (column: any): string => db.dialect?.casing?.getColumnCasing(column) ?? column.name;
      const tableName = sql.identifier(drizzleOps.getTableName(table));
      const twin = sql.identifier('same_identity');
      const run = (names: string[], physical = false) => {
        const identity = names.map((name) => sql`${tableName}.${sql.identifier(name)}`);
        // The database may not enforce a declared key, and a SQLite column can hide the row ID without being in
        // the Drizzle schema. Skip a row whose identity another row repeats, so that the write cannot reach both.
        const isUnique = sql`(select count(*) from ${table} as ${twin} where ${sql.join(
          names.map((name, index) => sql`${twin}.${sql.identifier(name)} = ${identity[index]}`), sql` and `)}) = 1`;
        const picked = db.select(Object.fromEntries(identity.map((part, index) => [index, part])))
          .from(table).where(physical ? matching : drizzleOps.and(matching, isUnique)).limit(1);
        // The lock makes PostgreSQL check the filter again after a concurrent change, and pick another row if needed.
        // It needs the UPDATE privilege, so a delete goes without.
        if (dialect === 'postgres' && operation === 'update') picked.for('update');
        const chosen = sql`(${sql.join(identity, sql`, `)}) = (${picked.getSQL()})`;
        // PostgreSQL can reach a newer version of the row than the one picked, so the write checks the filter too.
        const condition = dialect === 'postgres' ? drizzleOps.and(chosen, matching)! : chosen;
        return checkBinds(write(condition), where).execute();
      };
      const key = keyColumns(table);
      const keyNames = key && Object.values(key).map(nameOf);
      const isGone = async () => (await (db.$primary ?? db).select({ found: sql`1` }).from(table).where(matching).limit(1).execute()).length === 0;

      if (dialect === 'postgres') {
        // Tables that inherit from each other can repeat a key, so the physical table is part of the identity.
        // A child table need not enforce the key either; then the row's physical place, its ctid, identifies it.
        const hasPlace = config.relatedPageDialect !== 'cockroachdb';
        if (!keyNames && !hasPlace) throw withoutKey(operation);
        // Another writer can make a statement miss, above all without a key to follow a changed row: look again.
        for (let attempt = 0; attempt < 3; attempt++) {
          const useKey = keyNames && (attempt === 0 || !hasPlace);
          const rows = await run(['tableoid', ...(useKey ? keyNames : ['ctid'])], !useKey);
          if (rows.length > 0 || await isGone()) return rows;
        }
        return [];
      }

      const mapped = Object.values(drizzleOps.getTableColumns(table) as Record<string, any>)
        .map((column) => nameOf(column).toLowerCase());
      // Unlike a declared primary key, the row ID is never NULL.
      for (const rowid of ['_rowid_', 'rowid', 'oid'].filter((name) => !mapped.includes(name))) {
        try {
          const rows = await run([rowid]);
          if (rows.length > 0 || await isGone()) return rows;
        } catch (error) {
          const { message } = (unwrapQueryError(error) ?? {}) as { message?: unknown };
          if (!new RegExp(`no such column: \\S*${rowid}\\b`).test(String(message))) throw error;
          // Only a WITHOUT ROWID table has no row ID, and SQLite keeps NULL out of its primary key.
          break;
        }
      }
      const rows = keyNames ? await run(keyNames) : [];
      // A row matches, but nothing tells it apart from the other rows.
      if (rows.length === 0 && !await isGone()) throw withoutKey(operation);
      return rows;
    };

    const withoutKey = (operation: string) => new OperationNotSupportedError(
      `${operation} with where groups on a table without a primary key or a unique key of non-null columns`, 'drizzle',
    );

    /** Check the physical key after the locking read has acquired the table's metadata lock. */
    const hasMysqlUniqueKey = async (connection: any, table: any, key: Record<string, any>): Promise<boolean> => {
      const { sql } = drizzleOps;
      const { name, schema } = getMysqlTableConfig(table);
      const columnNames = Object.values(key).map((column) => connection.dialect?.casing?.getColumnCasing(column) ?? column.name);
      const schemaName = schema === undefined ? sql`database()` : sql`${schema}`;
      const matchesTableName = (column: drizzleOrm.SQL, target: drizzleOrm.SQL) =>
        sql`if(@@lower_case_table_names = 0, binary ${column} = binary ${target}, lower(${column}) = lower(${target}))`;
      const indexes = await connection.select({ found: sql`1` }).from(sql`information_schema.statistics as s`)
        .innerJoin(sql`information_schema.tables as t`, sql`binary s.table_schema = binary t.table_schema
          and binary s.table_name = binary t.table_name`)
        .where(sql`${matchesTableName(sql`s.table_schema`, schemaName)} and ${matchesTableName(sql`s.table_name`, sql`${name}`)}
          and t.engine = 'InnoDB' and s.non_unique = 0`)
        .groupBy(sql`s.index_name`)
        .having(sql`sum(case when lower(s.column_name) in (${sql.join(columnNames.map((column) => sql`${column.toLowerCase()}`), sql`, `)})
          then 0 else 1 end) = 0`)
        .limit(1).execute();
      return indexes.length > 0;
    };

    /** MySQL cannot return the changed row, so keep it locked from finding it until it is read back. */
    const updateOneMysqlRow = async ({ model, where, data, select }: UpdateParams): Promise<any> => {
      const primary = db.$primary ?? db;
      if (drizzleOps.is(primary.session, MySqlRemoteSession)) {
        throw new OperationNotSupportedError('update with where groups requires a transaction', 'drizzle');
      }
      const table = resolveTable(model);
      const key = keyColumns(table);
      if (!key || Reflect.get(table, Symbol.for('drizzle:IsAlias'))) throw withoutKey('update');
      const written = data as Record<string, unknown>;
      const hasKey = (values: Record<string, unknown>) =>
        drizzleOps.and(...Object.entries(key).map(([field, column]) => drizzleOps.eq(column, values[field])))!;
      const matching = buildWhere(drizzleOps, table, where, platform)!;
      // The clauses at the end of the list, where wrappers put the namespace, that still hold after the update.
      const scope = where.slice(where.reduce((end, node, index) => isWhereGroup(node) || node.connector === 'OR' ? index + 1 : end, 0))
        .filter((node) => !isWhereGroup(node) && /^eq(_exact)?$/.test(node.operator) && !Object.hasOwn(written, node.field));

      return primary.transaction(async (connection: any) => {
        // Every read locks: a plain read in a transaction can return an older version than the one the update changes.
        const find = async (condition: drizzleOrm.SQL | undefined, selection?: Record<string, any>) =>
          (await connection.select(selection).from(table).where(condition).limit(1).for('update').execute())[0];
        const picked = await find(matching, key);
        if (!picked) throw new NotFoundError(model, where);
        if (!await hasMysqlUniqueKey(connection, table, key)) {
          throw new OperationNotSupportedError('update with where groups requires an enforced unique key on an InnoDB table', 'drizzle');
        }
        const isPicked = hasKey(picked);
        const hasChangedKey = hasKey(Object.fromEntries(Object.keys(key).map((field) => [field, written[field] ?? picked[field]])));
        const isKeyTaken = Object.keys(key).some((field) => written[field] != null)
          && Boolean(await find(drizzleOps.and(hasChangedKey, drizzleOps.not(isPicked)), key));

        await connection.update(table).set(data).where(drizzleOps.and(isPicked, matching)).execute();
        if (isKeyTaken) {
          // MySQL would have refused the key, so a trigger gave the row another one, and the key leads to a different row.
          throw new QueryFailedError('The database changed the key of the updated row, so the row cannot be read back');
        }
        const row = await find(drizzleOps.and(hasChangedKey, buildWhere(drizzleOps, table, scope, platform)),
          select?.length ? Object.fromEntries(select.map((field) => [field, table[field]])) : undefined);
        if (!row) throw new NotFoundError(model, where);
        return row;
      });
    };

    const buildDeleteMany = (connection: typeof db, { model, where }: DeleteManyParams) => {
      const table = resolveTable(model, connection);
      const condition = buildWhere(drizzleOps, table, where, platform);
      return checkBinds(connection.delete(table).where(condition), where);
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
        const rows = await checkBinds(q.where(cond).limit(1), where).execute();
        return rows?.[0] ?? null;
      },

      async findMany<T = any>({ model, where, select, orderBy, limit, offset }: FindManyParams): Promise<T[]> {
        const tbl = resolveTable(model);
        const selection = select && select.length > 0 ? Object.fromEntries(select.map((k) => [k, (tbl as any)[k]])) : undefined;
        let q = db.select(selection as any).from(tbl);
        const cond = buildWhere(drizzleOps, tbl, where, platform);
        if (cond) q = q.where(cond) as any;
        const order = buildOrder(drizzleOps, tbl, orderBy);
        if (order && order.length > 0) q = q.orderBy(...order) as any;
        if (typeof limit === 'number') q = q.limit(limit) as any;
        if (typeof offset === 'number') q = q.offset(offset) as any;
        const rows = await checkBinds(q, where).execute();
        return rows as T[];
      },

      async update<T = any>({ model, where, data, select }: UpdateParams): Promise<T> {
        const tbl = resolveTable(model);
        if (isUnfilteredWhere(where)) {
          throw new Error('update requires a non-empty where clause; use updateMany to update all rows');
        }
        const grouped = where.some(isWhereGroup);
        if (grouped && dialect === 'mysql') return updateOneMysqlRow({ model, where, data, select });
        const write = (condition: unknown) => db.update(tbl).set(data as any).where(condition);
        if (dialect === 'mysql') {
          await write(buildWhere(drizzleOps, tbl, where, platform)).execute();
          const row = await this.findOne<T>({ model, where, select });
          if (!row) throw new NotFoundError(model, where);
          return row;
        } else {
          const returning = select && select.length > 0 ? Object.fromEntries(select.map((k) => [k, (tbl as any)[k]])) : undefined;
          const writeReturning = (condition: unknown) =>
            returning ? write(condition).returning(returning) : write(condition).returning();
          const res = await (grouped ? writeOneRow(tbl, where, 'update', writeReturning)
            : writeReturning(buildWhere(drizzleOps, tbl, where, platform)).execute());
          const row = Array.isArray(res) ? res[0] : (res as any);
          if (!row) throw new NotFoundError(model, where);
          return row as T;
        }
      },

      async updateMany({ model, where, data }: UpdateManyParams): Promise<number> {
        const tbl = resolveTable(model);
        const cond = buildWhere(drizzleOps, tbl, where, platform);
        const q = db.update(tbl).set(data as any).where(cond);
        const result = await checkBinds(q, where).execute();
        // drizzle returns driver-dependent result; for better-sqlite3 it's { changes: N, lastInsertRowid: X }
        return normalizeInternalResultCount(result);
      },

      async delete({ model, where }: DeleteParams): Promise<void> {
        const tbl = resolveTable(model);
        if (isUnfilteredWhere(where)) {
          throw new Error('delete requires a non-empty where clause; use deleteMany to delete all rows');
        }
        const write = (condition: unknown) => db.delete(tbl).where(condition);
        if (where.some(isWhereGroup) && dialect !== 'mysql') {
          await writeOneRow(tbl, where, 'delete', (condition) => write(condition).returning({ deleted: drizzleOps.sql`1` }));
          return;
        }
        const query = write(buildWhere(drizzleOps, tbl, where, platform));
        await (where.some(isWhereGroup) ? query.limit(1) : query).execute();
      },

      async deleteMany(params: DeleteManyParams): Promise<number> {
        const res = await buildDeleteMany(db, params).execute();
        return normalizeInternalResultCount(res);
      },

      async upsert<T = any>({ model, where, create, update, select, conflictTarget }: UpsertParams): Promise<T> {
        // The conflict target comes from plain clauses, and a conflict update ignores the filter.
        assertNoWhereGroups(where, 'drizzle');
        const tbl = resolveTable(model);
        if (!where || where.length === 0) throw new Error('upsert requires a non-empty where clause targeting unique columns');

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
        const query = db
          .select({ value: sql<number>`count(*)`.as('value') })
          .from(tbl)
          .where(cond);
        const rows = await checkBinds(query, where).execute();
        const v = rows?.[0]?.value;
        return typeof v === 'number' ? v : Number(v ?? 0);
      },

      async transaction<R>(fn: (trx: any) => Promise<R>, options?: Parameters<Adapter["transaction"]>[1]): Promise<R> {
        if (dialect === 'sqlite') {
          throw new OperationNotSupportedError('transaction', 'DrizzleAdapter (SQLite async transactions)');
        }
        if (dialect === 'mysql' && options?.isolationLevel) {
          throw new OperationNotSupportedError(
            'transaction isolation',
            'DrizzleAdapter (MySQL configurable isolation)'
          );
        }

        const execute = (): Promise<R> => db.transaction(async (trx: any) => {
          const child = drizzleAdapter({ ...config, db: trx });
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
          return await fn(inheritAdapterCodecs(child, txAdapter));
        }, options ? { isolationLevel: options.isolationLevel.replaceAll('_', ' ') } : undefined);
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
        operations: { batch: true, upsert: true, streaming: false, fulltext: true, returning: config.dialect !== 'mysql', strictUpdateNotFound: true, exactStringEquality: config.dialect !== 'mysql', jsonArrayMembership: config.dialect === 'postgres', caseInsensitiveContains: true, whereGroups: true },
        transactions: { supported: config.dialect !== 'sqlite', nested: false, configurableIsolation: config.dialect === 'postgres', isolation: config.dialect === 'postgres' ? [...postgresIsolationLevels] : undefined },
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
  const { upsert } = adapter;
  return Object.assign(adapter, {
    internal: internalCrud,
    rawSql,
    async upsert<T = any>(params: UpsertParams): Promise<T> {
      // Before the factory checks the limits, so that every group gets the same error.
      assertNoWhereGroups(params.where, 'drizzle');
      return upsert<T>(params);
    },
  });
}

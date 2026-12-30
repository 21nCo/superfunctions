/**
 * Kysely adapter
 *
 * Maps the Superfunctions Adapter interface to Kysely query builder.
 * Kysely is a type-safe SQL query builder for TypeScript.
 */

import type {
  DeleteQueryNode, InsertQueryNode, OperationNode, SelectionNode, SelectQueryNode, TableNode, UpdateQueryNode,
} from 'kysely';
import type {
  Adapter,
  AdapterContext,
  AdapterSchemaInput,
  AdapterImplementation,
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
} from '../../adapter/types.js';
import { exactTextSql } from '../exact-text-sql.js';
import { escapedLikeSql, escapeLikeWildcards, icontainsSql } from '../icontains-sql.js';
import { ICONTAINS, MATCHES_NOTHING, storedFormError } from '../../adapter/icontains.js';
import { createAdapterFactory, wrapDeleteManyReturning } from '../../adapter/factory.js';
import { assertNoWhereGroups, listWhereClauses } from '../../adapter/where-groups.js';
import { getDeleteReturningScopes } from '../../adapter/delete-returning-scope.js';
import { NotFoundError, OperationNotSupportedError } from '../../adapter/errors.js';
import { assertJsonArrayMembershipValue, JSON_ARRAY_CONTAINS_ANY, postgresTextArrayLiteral } from '../../adapter/json-array-membership.js';
import { unsupportedRelatedPage } from '../../adapter/related-page.js';
import { createKyselyInternalCrud, createKyselyRawSql, getKyselySql } from './internal.js';
import { normalizeAdapterSchema } from '../../adapter/schema-codecs.js';
import { postgresIsolationLevels, runPostgresTransaction } from '../postgres-transaction.js';
import { createSqliteModelInspector } from '../sqlite-inspection.js';
import { foldIdentifier as foldSqliteIdentifier } from '../sqlite-metadata.js';
import { canDecodeStoredText, executeDeleteReturning } from './delete-returning.js';

export type KyselyDialect = 'postgres' | 'mysql' | 'sqlite';

export interface KyselyAdapterConfig {
  db: any; // Kysely instance
  dialect: KyselyDialect;
  schema: Record<string, string>; // model name -> table name
  /**
   * @deprecated Function authors should wrap incoming adapters with
   * `wrapWithSchema(adapter, getSchema(...))` inside their create/init function.
   * This option remains for compatibility and app-level direct adapter usage.
   */
  adapterSchema?: AdapterSchemaInput;
  schemaVersionsTable?: string; // optional table name for schema versions
  namespace?: any;
  debug?: boolean;
}

/**
 * Reference a column inside a raw SQL fragment.
 */
function textColumn(eb: any, field: string, dialect: KyselyDialect, table: string): any {
  if (dialect !== 'sqlite' || field.includes('.')) return eb.ref(field);
  // An unknown unqualified identifier can be interpreted as a string literal.
  const sql = getKyselySql();
  const [tableName, alias] = table.split(' as ');
  const qualifier = alias === undefined ? sql.table(tableName) : sql.id(alias.trim());
  // Kysely's dotted reference parser trims its parts. Preserve the bare field's spelling.
  return sql`${qualifier}.${sql.id(field)}`;
}

/** `column LIKE before + text + after`, where every character of `text` stands for itself. */
function textSearch(
  eb: any, field: string, dialect: KyselyDialect, table: string, before: string, text: string, after: string,
): any {
  const column = textColumn(eb, field, dialect, table);
  // Without ESCAPE, PostgreSQL accepts bytea columns, and SQLite calls a replaced
  // two-argument like() and can use a trigram index. Only these characters need it.
  if (!/[\\%_]/.test(text)) return eb(column, 'like', `${before}${text}${after}`);
  return escapedLikeSql(getKyselySql(), column, `${before}${escapeLikeWildcards(text)}${after}`);
}

/**
 * Apply where clauses to Kysely query builder
 */
/**
 * Build a single Kysely expression for one WHERE clause.
 */
function buildClauseExpression(eb: any, clause: WhereClause, dialect: KyselyDialect, table: string): any {
  const { field, operator, value } = clause;

  switch (operator) {
    case 'eq_exact':
      return exactTextSql(getKyselySql(), dialect, textColumn(eb, field, dialect, table), value);
    case 'eq':
      return value === null ? eb(field, 'is', null) : eb(field, '=', value);
    case 'ne':
      return value === null ? eb(field, 'is not', null) : eb(field, '!=', value);
    case 'gt':
      return eb(field, '>', value);
    case 'gte':
      return eb(field, '>=', value);
    case 'lt':
      return eb(field, '<', value);
    case 'lte':
      return eb(field, '<=', value);
    case 'in':
      return eb(field, 'in', Array.isArray(value) ? value : [value]);
    case 'not_in':
      return eb(field, 'not in', Array.isArray(value) ? value : [value]);
    case 'contains':
      return textSearch(eb, field, dialect, table, '%', String(value), '%');
    case 'starts_with':
      return textSearch(eb, field, dialect, table, '', String(value), '%');
    case 'ends_with':
      return textSearch(eb, field, dialect, table, '%', String(value), '');
    case 'icontains':
      return icontainsSql(getKyselySql(), dialect, textColumn(eb, field, dialect, table), value);
    case 'json_array_contains_any': {
      if (dialect !== 'postgres') throw new OperationNotSupportedError(JSON_ARRAY_CONTAINS_ANY, 'kysely');
      assertJsonArrayMembershipValue(field, value);
      const sql = getKyselySql();
      const column = eb.ref(field);
      // `?|` is served by a GIN jsonb_ops index; the type guard excludes object keys and top-level strings.
      return sql<boolean>`(jsonb_typeof(${column}) = 'array' and ${column} ?| ${sql.val(postgresTextArrayLiteral(value))}::text[])`;
    }
    default:
      throw new Error(`Unsupported operator: ${operator}`);
  }
}

function applyWhere(qb: any, where: WhereNode[], dialect: KyselyDialect, table: string): any {
  assertNoWhereGroups(where, 'kysely');
  if (!where || where.length === 0) return qb;

  // Build a single grouped expression so connector precedence is explicit.
  // The connector on clause i joins the running combination with clause i
  // (left-associative), matching the Drizzle/Prisma adapters. Previously the
  // flat `.where(...).orWhere(...)` chaining left grouping to SQL operator
  // precedence, so an intended `(a OR b) AND __ns=...` became
  // `a OR (b AND __ns=...)`, which could leak rows across namespaces.
  return qb.where((eb: any) => {
    let combined = buildClauseExpression(eb, where[0], dialect, table);
    for (let i = 1; i < where.length; i++) {
      const clause = where[i];
      const expr = buildClauseExpression(eb, clause, dialect, table);
      combined = clause.connector === 'OR' ? eb.or([combined, expr]) : eb.and([combined, expr]);
    }
    return combined;
  });
}

/**
 * Apply orderBy to Kysely query builder
 */
function applyOrderBy(qb: any, orderBy?: OrderBy[]): any {
  if (!orderBy || orderBy.length === 0) return qb;
  let builder = qb;
  for (const order of orderBy) {
    builder = builder.orderBy(order.field, order.direction);
  }
  return builder;
}

/**
 * Apply select to Kysely query builder
 */
function applySelect(qb: any, select?: string[]): any {
  if (!select || select.length === 0) return qb.selectAll();
  return qb.select(select);
}

function inspectProjectionColumn({ selection }: SelectionNode): string {
  if (selection.kind !== 'ReferenceNode' || selection.table || selection.column.kind !== 'ColumnNode') {
    throw new Error('SQLite inspection requires simple unqualified Kysely columns');
  }
  return selection.column.column.name;
}

function compareIdentifiers(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function validateSqliteMutationTargets(
  db: KyselyAdapterConfig['db'],
  modelTable: string,
  table: string,
  schema: string | undefined,
): void {
  // toOperationNode applies the same identifier plugins without running SQL.
  const insert: InsertQueryNode = db.insertInto(modelTable).toOperationNode();
  const update: UpdateQueryNode = db.updateTable(modelTable).toOperationNode();
  const remove: DeleteQueryNode = db.deleteFrom(modelTable).toOperationNode();
  const matches = (node: OperationNode | undefined) => {
    const target = node as TableNode | undefined;
    if (target?.kind !== 'TableNode' || foldSqliteIdentifier(target.table.identifier.name) !== foldSqliteIdentifier(table)) {
      return false;
    }
    const targetSchema = target.table.schema?.name;
    return schema === undefined ? targetSchema === undefined :
      targetSchema !== undefined && foldSqliteIdentifier(targetSchema) === foldSqliteIdentifier(schema);
  };
  if (insert.with || update.with || remove.with || remove.from.froms.length !== 1 ||
    ![insert.into, update.table, remove.from.froms[0]].every(matches)) {
    throw new Error('Kysely plugin changed the SQLite table across CRUD operations');
  }
}

/**
 * Apply RETURNING to an insert/update builder (Postgres and SQLite).
 * No select or an empty select returns every column; otherwise only the
 * selected columns.
 */
function applyReturning(qb: any, select?: string[]): any {
  if (!select || select.length === 0) return qb.returningAll();
  return qb.returning(select);
}

export function kyselyAdapter(config: KyselyAdapterConfig): Adapter {
  if (!config?.db) throw new Error('kyselyAdapter: config.db is required');
  if (!config?.schema) throw new Error('kyselyAdapter: config.schema is required');
  const rawSql = createKyselyRawSql(config.db, config.dialect);

  const createImpl = (ctx: AdapterContext): AdapterImplementation => {
    const { db, schema, dialect, schemaVersionsTable } = config;

    const resolveTable = (model: string): string => {
      const tableName = schema[model];
      if (!tableName) throw new Error(`Kysely adapter: no table mapping for model "${model}"`);
      return tableName;
    };

    // The SQL filter sees stored text, not what a result plugin turns it into.
    // Build the query before awaiting this: the caller can change its where or data meanwhile.
    const refuseDecodedIcontains = async (where: WhereNode[] | undefined) => {
      const search = listWhereClauses(where)
        .find((clause) => clause.operator === ICONTAINS && clause.value !== MATCHES_NOTHING);
      if (search && await canDecodeStoredText(db)) {
        throw storedFormError(search.field, 'a Kysely plugin can change result values');
      }
    };

    const buildDeleteMany = (connection: typeof db, { model, where }: DeleteManyParams) => {
      const table = resolveTable(model);
      return applyWhere(connection.deleteFrom(table), where ?? [], dialect, table);
    };

    return {
      ...unsupportedRelatedPage('kysely'),
      inspectSqliteModel: dialect === 'sqlite' ? createSqliteModelInspector(rawSql, ({ model, fields }) => {
        const modelTable = resolveTable(model);
        const query = db.selectFrom(modelTable);
        const readProjection = (select: string[]) => {
          const node: SelectQueryNode = applySelect(query, select).toOperationNode();
          const from = node.from?.froms;
          const table = from?.[0] as TableNode | undefined;
          if (
            from?.length !== 1 || table?.kind !== 'TableNode' || node.with || node.joins?.length ||
            node.setOperations?.length || node.frontModifiers?.some((modifier) => modifier.rawModifier) ||
            node.endModifiers?.some((modifier) => modifier.rawModifier)
          ) {
            throw new Error('SQLite inspection requires a single plain Kysely table');
          }
          return { table: table.table.identifier.name, schema: table.table.schema?.name, selections: node.selections };
        };
        const { table, schema, selections } = readProjection([...fields]);
        validateSqliteMutationTargets(db, modelTable, table, schema);
        const projectedColumns = fields.length > 0
          ? (selections ?? []).map(inspectProjectionColumn).sort(compareIdentifiers)
          : [];
        // Resolve fields individually to tolerate reordering, then check that
        // the combined projection still uses the same columns and counts.
        const columnEntries = fields.map((field) => {
          const projection = readProjection([field]);
          if (projection.table !== table || projection.schema !== schema || projection.selections?.length !== 1) {
            throw new Error(`No simple Kysely column for field "${field}"`);
          }
          return [field, inspectProjectionColumn(projection.selections[0])] as const;
        });
        const mappedColumns = columnEntries.map(([, column]) => column).sort(compareIdentifiers);
        if (projectedColumns.length !== mappedColumns.length ||
          projectedColumns.some((column, index) => column !== mappedColumns[index])) {
          throw new Error('Kysely plugin changed the columns in the combined projection');
        }
        return { table, schema, columns: Object.fromEntries(columnEntries) };
      }) : undefined,

      async create<T = any>({ model, data, select }: CreateParams): Promise<T> {
        const table = resolveTable(model);
        let qb = db.insertInto(table).values(data);

        if (dialect === 'mysql') {
          await qb.execute();
          // MySQL doesn't support returning; re-select if needed
          if (select && select.length > 0) {
            // Use 'id' field convention for re-selecting the inserted row
            const idValue = (data as any)['id'];
            if (!idValue) {
              throw new Error('Kysely adapter: MySQL create requires "id" field in data for re-selection');
            }
            let selectQb = db.selectFrom(table).where('id', '=', idValue);
            selectQb = applySelect(selectQb, select);
            const row = await selectQb.executeTakeFirst();
            return row as T;
          }
          return data as T;
        } else {
          qb = applyReturning(qb, select);
          const result = await qb.executeTakeFirst();
          return result as T;
        }
      },

      async findOne<T = any>({ model, where, select }: FindOneParams): Promise<T | null> {
        const table = resolveTable(model);
        let qb = db.selectFrom(table);
        qb = applyWhere(qb, where, dialect, table);
        qb = applySelect(qb, select);
        await refuseDecodedIcontains(where);
        const result = await qb.executeTakeFirst();
        return (result as T) ?? null;
      },

      async findMany<T = any>({ model, where, select, orderBy, limit, offset }: FindManyParams): Promise<T[]> {
        const table = resolveTable(model);
        let qb = db.selectFrom(table);
        qb = applyWhere(qb, where ?? [], dialect, table);
        qb = applySelect(qb, select);
        qb = applyOrderBy(qb, orderBy);
        if (typeof limit === 'number') qb = qb.limit(limit);
        if (typeof offset === 'number') qb = qb.offset(offset);
        await refuseDecodedIcontains(where);
        const results = await qb.execute();
        return results as T[];
      },

      async update<T = any>({ model, where, data, select }: UpdateParams): Promise<T> {
        const table = resolveTable(model);
        if (!where || where.length === 0) {
          throw new Error('update requires a non-empty where clause; use updateMany to update all rows');
        }
        let qb = db.updateTable(table).set(data);
        qb = applyWhere(qb, where, dialect, table);
        await refuseDecodedIcontains(where);

        if (dialect === 'mysql') {
          await qb.execute();
          // Re-select for MySQL
          let selectQb = db.selectFrom(table);
          selectQb = applyWhere(selectQb, where, dialect, table);
          selectQb = applySelect(selectQb, select);
          const row = await selectQb.executeTakeFirst();
          if (!row) throw new NotFoundError(model, where);
          return row as T;
        } else {
          qb = applyReturning(qb, select);
          const result = await qb.executeTakeFirst();
          if (!result) throw new NotFoundError(model, where);
          return result as T;
        }
      },

      async delete({ model, where }: DeleteParams): Promise<void> {
        const table = resolveTable(model);
        if (!where || where.length === 0) {
          throw new Error('delete requires a non-empty where clause; use deleteMany to delete all rows');
        }
        let qb = db.deleteFrom(table);
        qb = applyWhere(qb, where, dialect, table);
        await refuseDecodedIcontains(where);
        await qb.execute();
      },

      async createMany<T = any>({ model, data, select }: CreateManyParams): Promise<T[]> {
        const table = resolveTable(model);
        let qb = db.insertInto(table).values(data);

        if (dialect === 'mysql') {
          await qb.execute();
          return data as T[];
        } else {
          qb = applyReturning(qb, select);
          const results = await qb.execute();
          return results as T[];
        }
      },

      async updateMany({ model, where, data }: UpdateManyParams): Promise<number> {
        const table = resolveTable(model);
        let qb = db.updateTable(table).set(data);
        qb = applyWhere(qb, where ?? [], dialect, table);
        await refuseDecodedIcontains(where);
        // execute() resolves to an array of results; the UpdateResult carrying
        // numUpdatedRows (a bigint) is the single result of executeTakeFirst().
        const result = await qb.executeTakeFirst();
        return Number(result?.numUpdatedRows ?? 0);
      },

      async deleteMany(params: DeleteManyParams): Promise<number> {
        const qb = buildDeleteMany(db, params);
        await refuseDecodedIcontains(params.where);
        const result = await qb.executeTakeFirst();
        return Number(result?.numDeletedRows ?? 0);
      },

      async upsert<T = any>({ model, where, create, update, select, conflictTarget }: UpsertParams): Promise<T> {
        assertNoWhereGroups(where, 'kysely');
        const table = resolveTable(model);

        const hasUpdate = update && Object.keys(update).length > 0;

        // Kysely doesn't have native upsert; use insert...onConflict or fallback to update/insert
        if (dialect === 'postgres' || dialect === 'sqlite') {
          const target = conflictTarget ?? (where.length > 0 ? where[0].field : 'id');
          const conflictColumns = Array.isArray(target) ? target : [target];
          if (conflictColumns.length === 0 || conflictColumns.some(column => typeof column !== 'string' || column.length === 0)) {
            throw new TypeError('conflictTarget must contain at least one nonempty column');
          }
          let qb = hasUpdate
            ? db.insertInto(table).values(create)
                .onConflict((oc: any) => oc.columns(conflictColumns).doUpdateSet(update))
            : db.insertInto(table).values(create)
                .onConflict((oc: any) => oc.columns(conflictColumns).doNothing());

          qb = applyReturning(qb, select);
          const result = await qb.executeTakeFirst();
          // doNothing returns no rows on conflict; find the conflicting row by
          // the conflict columns' values (from create, else from where), since
          // the conflict target can name columns that where does not filter on.
          if (!result && !hasUpdate) {
            const conflictWhere = conflictColumns
              .map((field): WhereClause | null => {
                if (Object.prototype.hasOwnProperty.call(create, field) && create[field] !== undefined) {
                  return { field, operator: 'eq', value: create[field] };
                }
                const fromWhere = where.find((clause) => clause.field === field && clause.operator === 'eq');
                return fromWhere ? { field, operator: 'eq', value: fromWhere.value } : null;
              })
              .filter((clause): clause is WhereClause => clause !== null);
            // Keep every caller clause (tenant or owner scope included) and AND
            // the conflict columns' values onto it.
            const reselectWhere = conflictWhere.length === conflictColumns.length ? [...where, ...conflictWhere] : where;
            const row = await this.findOne<T>({ model, where: reselectWhere, select });
            if (row || reselectWhere === where) return row as T;
            // A unique index can compare differently from column equality (for
            // example SQLite COLLATE NOCASE or RTRIM); without an exact match,
            // fall back to the caller's where as before.
            return (await this.findOne<T>({ model, where, select })) as T;
          }
          return result as T;
        } else {
          if (!hasUpdate) {
            // MySQL: INSERT IGNORE equivalent — just try inserting, ignore duplicate
            const columns = Object.keys(create);
            const values = Object.values(create);

            const escapeIdentifier = (identifier: string): string => {
              return `\`${identifier.replace(/`/g, '``')}\``;
            };

            const sql = `
              INSERT IGNORE INTO ${escapeIdentifier(table)} (${columns.map(escapeIdentifier).join(', ')})
              VALUES (${columns.map(() => '?').join(', ')})
            `;
            await db.executeQuery({ sql, parameters: values } as any);

            const result = await this.findOne<T>({ model, where, select });
            if (!result) {
              throw new Error('Upsert succeeded but failed to retrieve result');
            }
            return result;
          }

          // MySQL: use INSERT...ON DUPLICATE KEY UPDATE for atomic upsert
          const allData = { ...create, ...update };
          const columns = Object.keys(allData);
          const values = Object.values(allData);

          const escapeIdentifier = (identifier: string): string => {
            return `\`${identifier.replace(/`/g, '``')}\``;
          };

          const updateSet = Object.keys(update)
            .map(key => `${escapeIdentifier(key)} = VALUES(${escapeIdentifier(key)})`)
            .join(', ');

          const sql = `
            INSERT INTO ${escapeIdentifier(table)} (${columns.map(escapeIdentifier).join(', ')})
            VALUES (${columns.map(() => '?').join(', ')})
            ON DUPLICATE KEY UPDATE ${updateSet}
          `;

          await db.executeQuery({ sql, parameters: values } as any);

          const result = await this.findOne<T>({ model, where, select });
          if (!result) {
            throw new Error('Upsert succeeded but failed to retrieve result');
          }
          return result;
        }
      },

      async count({ model, where }: CountParams): Promise<number> {
        const table = resolveTable(model);
        let qb = db.selectFrom(table).select(db.fn.countAll().as('count'));
        qb = applyWhere(qb, where ?? [], dialect, table);
        await refuseDecodedIcontains(where);
        const result = await qb.executeTakeFirst();
        return Number((result as any)?.count ?? 0);
      },

      async transaction<R>(fn: (trx: any) => Promise<R>, options?: Parameters<Adapter['transaction']>[1]): Promise<R> {
        const transaction = db.transaction();
        const builder = options
          ? transaction.setIsolationLevel(options.isolationLevel.replaceAll('_', ' '))
          : transaction;
        const execute = (): Promise<R> => builder.execute((trx: any) => {
          const child = kyselyAdapter({ ...config, db: trx });
          if (dialect === 'postgres') {
            Object.assign(child, {
              deleteManyReturning: wrapDeleteManyReturning(ctx, async (params) => {
                const returning = buildDeleteMany(trx.withoutPlugins(), params).returningAll();
                return executeDeleteReturning(trx, schema[params.model], returning, getDeleteReturningScopes(params));
              }),
            });
          }
          return fn(child);
        });
        return dialect === 'postgres' ? runPostgresTransaction(execute) : execute();
      },

      async initialize(): Promise<void> {
        // Kysely doesn't require explicit initialization
      },

      async isHealthy() {
        try {
          // Simple health check: select 1
          const result = await db.selectFrom(resolveTable(Object.keys(schema)[0])).select(db.fn.countAll().as('count')).executeTakeFirst();
          void result; // ignore result
          return { healthy: true, uptime: 0 };
        } catch {
          return { healthy: false, uptime: 0 };
        }
      },

      async close(): Promise<void> {
        if (db.destroy) await db.destroy();
      },

      async getSchemaVersion(namespace: string): Promise<number> {
        if (!schemaVersionsTable) return 0;
        try {
          const result = await db
            .selectFrom(schemaVersionsTable)
            .select('version')
            .where('namespace', '=', namespace)
            .executeTakeFirst();
          return result?.version ?? 0;
        } catch {
          return 0;
        }
      },

      async setSchemaVersion(namespace: string, version: number): Promise<void> {
        if (!schemaVersionsTable) {
          throw new OperationNotSupportedError('setSchemaVersion', 'KyselyAdapter (schemaVersionsTable not configured)');
        }
        const now = new Date().toISOString();
        const existing = await this.getSchemaVersion(namespace);
        if (existing === 0) {
          await db.insertInto(schemaVersionsTable).values({ namespace, version, appliedAt: now }).execute();
        } else {
          await db
            .updateTable(schemaVersionsTable)
            .set({ version, appliedAt: now })
            .where('namespace', '=', namespace)
            .execute();
        }
      },

      async validateSchema(): Promise<{ valid: boolean; errors?: string[] }> {
        return { valid: true };
      },
    };
  };

  const factory = createAdapterFactory({
    config: {
      adapterId: 'kysely',
      adapterName: 'Kysely Adapter',
      debug: config.debug ?? false,
      namespace: config.namespace,
      capabilities: {
        types: { json: true, dates: true, booleans: config.dialect !== 'sqlite', bigint: true, uuid: true, enum: true },
        operations: { batch: true, upsert: true, streaming: false, fulltext: false, returning: config.dialect !== 'mysql', strictUpdateNotFound: true, exactStringEquality: config.dialect !== 'mysql', jsonArrayMembership: config.dialect === 'postgres', caseInsensitiveContains: true },
        transactions: {
          supported: true,
          nested: false,
          configurableIsolation: config.dialect === 'postgres',
          isolation: config.dialect === 'postgres' ? [...postgresIsolationLevels] : undefined,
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
  const internalCrud = createKyselyInternalCrud(config.db, config.dialect);
  return Object.assign(adapter, { internal: internalCrud, rawSql });
}

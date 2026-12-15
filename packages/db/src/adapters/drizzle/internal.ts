import { sql as drizzleSql } from 'drizzle-orm';
import type {
  InternalCrud,
  InternalColumnDef,
  InternalWhereClause,
  RawSqlExecutor,
  RawSqlValue,
} from '../../adapter/types.js';
import {
  assertInternalColumnDefs,
  assertInternalTableName,
  assertInternalWhereClauses,
  internalListOperatorValues,
  internalOperatorSql,
  isInternalListOperator,
  normalizeInternalResultCount,
  parseInternalOrderBy,
  quoteInternalIdentifier,
  splitRawSqlPlaceholders,
} from '../internal-utils.js';

export type DrizzleDialect = 'postgres' | 'mysql' | 'sqlite';

function loadDrizzleSql() {
  return drizzleSql;
}

function buildWhereClause(
  where: InternalWhereClause[],
  dialect: DrizzleDialect,
): { fragment: any; empty: boolean } {
  if (where.length === 0) {
    return { fragment: null, empty: true };
  }

  assertInternalWhereClauses(where);
  const sql = loadDrizzleSql();

  function buildCondition(clause: InternalWhereClause): any {
    const fieldSql = sql.raw(quoteInternalIdentifier(clause.field, dialect));

    if (clause.value === null && clause.op === 'eq') {
      return sql`${fieldSql} IS NULL`;
    }

    if (clause.value === null && clause.op === 'ne') {
      return sql`${fieldSql} IS NOT NULL`;
    }

    if (isInternalListOperator(clause.op)) {
      const values = internalListOperatorValues(clause.value, clause.op);
      if (values.length === 0) {
        return sql.raw(clause.op === 'in' ? '1 = 0' : '1 = 1');
      }
      return sql`${fieldSql} ${sql.raw(internalOperatorSql(clause.op))} (${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      )})`;
    }

    return sql`${fieldSql} ${sql.raw(internalOperatorSql(clause.op))} ${clause.value}`;
  }

  let combined = buildCondition(where[0]);
  for (let i = 1; i < where.length; i++) {
    combined = sql`${combined} AND ${buildCondition(where[i])}`;
  }

  return { fragment: combined, empty: false };
}

export function createDrizzleInternalCrud(
  db: any,
  dialect: DrizzleDialect,
  drizzleSqlImpl: ReturnType<typeof loadDrizzleSql> = loadDrizzleSql(),
): InternalCrud {
  const ensurePromises = new Map<string, Promise<void>>();
  const sql = drizzleSqlImpl;

  // Dialect-aware execution helpers
  const isSQLite = dialect === 'sqlite';

  async function executeRaw(query: any): Promise<any> {
    if (isSQLite && typeof db.run === 'function') {
      // SQLite (better-sqlite3): use db.run()
      return await db.run(query);
    } else {
      // Postgres/MySQL: use db.execute()
      return await db.execute(query);
    }
  }

  async function queryRaw(query: any): Promise<any[]> {
    if (isSQLite && typeof db.all === 'function') {
      // SQLite (better-sqlite3): use db.all()
      return await db.all(query);
    } else {
      // Postgres/MySQL: use db.execute() which returns rows directly or in .rows property
      const result = await db.execute(query);
      // For Postgres, result is an array of rows directly
      // For MySQL, result might be { rows } or just the array
      return Array.isArray(result) ? result : (result?.rows ?? []);
    }
  }

  return {
    async ensureTable(name: string, columns: InternalColumnDef[]): Promise<void> {
      assertInternalTableName(name);
      assertInternalColumnDefs(columns);

      // Use a promise-based lock to prevent concurrent DDL for the same table.
      // Without this, concurrent calls pass the guard before any completes,
      // causing PostgreSQL pg_type duplicate key errors on CREATE TABLE IF NOT EXISTS.
      if (ensurePromises.has(name)) return ensurePromises.get(name)!;

      const promise = (async () => {
        const colDefs = columns.map((col) => {
          const sqlType = col.type === 'text' ? 'TEXT' : 'INTEGER';
          const pk = col.primaryKey ? ' PRIMARY KEY' : '';
          return `${quoteInternalIdentifier(col.name, dialect)} ${sqlType}${pk}`;
        });

        const ddl = `CREATE TABLE IF NOT EXISTS ${quoteInternalIdentifier(name, dialect)} (${colDefs.join(', ')})`;
        await executeRaw(sql.raw(ddl));
      })();

      ensurePromises.set(name, promise);
      try {
        await promise;
      } catch (error) {
        ensurePromises.delete(name);
        throw error;
      }
    },

    async create(
      table: string,
      data: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      assertInternalTableName(table);
      const cols = Object.keys(data);
      if (cols.length === 0) {
        throw new Error('create: data must not be empty');
      }
      cols.forEach((col) => assertInternalColumnDefs([{ name: col, type: 'text' }]));
      const vals = cols.map((k) => data[k]);
      const quotedColumns = cols.map((col) => quoteInternalIdentifier(col, dialect)).join(', ');

      const query = sql`INSERT INTO ${sql.raw(quoteInternalIdentifier(table, dialect))} (${sql.raw(quotedColumns)}) VALUES (${sql.join(
        vals.map((v) => sql`${v}`),
        sql`, `,
      )})`;

      await executeRaw(query);
      if (data.id !== undefined && data.id !== null) {
        return (
          (await this.findOne(table, [{ field: 'id', op: 'eq', value: data.id }])) ??
          data
        );
      }
      return data;
    },

    async findOne(
      table: string,
      where: InternalWhereClause[],
    ): Promise<Record<string, unknown> | null> {
      assertInternalTableName(table);
      const { fragment, empty } = buildWhereClause(where, dialect);

      const query = empty
        ? sql`SELECT * FROM ${sql.raw(quoteInternalIdentifier(table, dialect))} LIMIT 1`
        : sql`SELECT * FROM ${sql.raw(quoteInternalIdentifier(table, dialect))} WHERE ${fragment} LIMIT 1`;

      const rows = await queryRaw(query);
      return rows[0] ?? null;
    },

    async findMany(
      table: string,
      where: InternalWhereClause[],
      opts?: { orderBy?: string; limit?: number },
    ): Promise<Record<string, unknown>[]> {
      assertInternalTableName(table);
      const { fragment, empty } = buildWhereClause(where, dialect);

      let query;
      if (empty) {
        query = sql`SELECT * FROM ${sql.raw(quoteInternalIdentifier(table, dialect))}`;
      } else {
        query = sql`SELECT * FROM ${sql.raw(quoteInternalIdentifier(table, dialect))} WHERE ${fragment}`;
      }

      if (opts?.orderBy) {
        const order = parseInternalOrderBy(opts.orderBy);
        query = sql`${query} ORDER BY ${sql.raw(quoteInternalIdentifier(order.field, dialect))} ${sql.raw(order.direction)}`;
      }

      if (typeof opts?.limit === 'number') {
        query = sql`${query} LIMIT ${Math.trunc(opts.limit)}`;
      }

      return await queryRaw(query);
    },

    async update(
      table: string,
      where: InternalWhereClause[],
      data: Record<string, unknown>,
    ): Promise<number> {
      assertInternalTableName(table);
      const cols = Object.keys(data);
      cols.forEach((col) => assertInternalColumnDefs([{ name: col, type: 'text' }]));
      if (cols.length === 0) {
        return 0;
      }

      const setParts = cols.map((col) => sql`${sql.raw(quoteInternalIdentifier(col, dialect))} = ${data[col]}`);
      const setClause = sql.join(setParts, sql`, `);

      const { fragment, empty } = buildWhereClause(where, dialect);

      const query = empty
        ? sql`UPDATE ${sql.raw(quoteInternalIdentifier(table, dialect))} SET ${setClause}`
        : sql`UPDATE ${sql.raw(quoteInternalIdentifier(table, dialect))} SET ${setClause} WHERE ${fragment}`;

      const result = await executeRaw(query);
      return normalizeInternalResultCount(result);
    },

    async delete(
      table: string,
      where: InternalWhereClause[],
    ): Promise<number> {
      assertInternalTableName(table);
      const { fragment, empty } = buildWhereClause(where, dialect);

      const query = empty
        ? sql`DELETE FROM ${sql.raw(quoteInternalIdentifier(table, dialect))}`
        : sql`DELETE FROM ${sql.raw(quoteInternalIdentifier(table, dialect))} WHERE ${fragment}`;

      const result = await executeRaw(query);
      return normalizeInternalResultCount(result);
    },
  };
}

function buildDrizzleRawSql(
  sql: ReturnType<typeof loadDrizzleSql>,
  dialect: DrizzleDialect,
  text: string,
  params: readonly RawSqlValue[],
) {
  const chunks = splitRawSqlPlaceholders(text, params, dialect);
  let query = sql.raw(chunks[0]);
  params.forEach((param, index) => {
    query = sql`${query}${param}${sql.raw(chunks[index + 1])}`;
  });
  return query;
}

export function createDrizzlePostgresTupleReader(db: any, sql: ReturnType<typeof loadDrizzleSql>) {
  return async (text: string, params: readonly RawSqlValue[]): Promise<unknown[][]> => {
    const query = db.dialect.sqlToQuery(buildDrizzleRawSql(sql, 'postgres', text, params));
    // Use Drizzle's positional query path so driver column-name transforms
    // cannot change how the projection or eligibility flag is interpreted.
    return db.session.prepareQuery(query, undefined, undefined, true, (rows: unknown[][]) => rows).execute();
  };
}

export function createDrizzleRawSql(
  db: any,
  dialect: DrizzleDialect,
  drizzleSqlImpl: ReturnType<typeof loadDrizzleSql> = loadDrizzleSql(),
): RawSqlExecutor {
  return {
    dialect,

    async query(text, params = []) {
      const query = buildDrizzleRawSql(drizzleSqlImpl, dialect, text, params);
      if (dialect === 'sqlite') {
        // better-sqlite3, libSQL and D1 all return rows from db.all()
        return await db.all(query);
      }
      const result = await db.execute(query);
      if (dialect === 'mysql') {
        // mysql2 returns [rows, fields]
        return Array.isArray(result) ? result[0] : (result?.rows ?? []);
      }
      // postgres-js returns the rows array; node-postgres and PGlite return { rows }
      return Array.isArray(result) ? result : (result?.rows ?? []);
    },

    async execute(text, params = []) {
      const query = buildDrizzleRawSql(drizzleSqlImpl, dialect, text, params);
      if (dialect === 'sqlite') {
        await db.run(query);
      } else {
        await db.execute(query);
      }
    },
  };
}

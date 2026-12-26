import type { Adapter, RawSqlExecutor, RawSqlValue } from '@superfunctions/db';
import { PgDialect, PgTransaction, type PgTransactionConfig } from 'drizzle-orm/pg-core';
import { PgRemoteDatabase, PgRemoteSession, type PgRemoteQueryResultHKT, type RemoteCallback } from 'drizzle-orm/pg-proxy';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

/**
 * A `@superfunctions/db` database on Postgres, from its Drizzle or Kysely
 * adapter. The caller owns its connection. MemoryFn runs its own SQL on it, so
 * the row namespaces of `@superfunctions/db` do not apply: tenants are
 * separated by `tenant_id` only. Set no plugin or driver option that renames
 * keys inside JSON results (Kysely's `CamelCasePlugin` does so by default): it
 * would rename the keys of a memory's metadata as well. On the postgres.js
 * driver, a statement that fails inside an inner transaction rolls the outer
 * one back too, even when its error is caught: the driver insists on it.
 */
export type MemoryDatabase = Pick<Adapter, 'rawSql' | 'transaction'>;

type Operation<T> = (tx: DatabaseTransaction) => Promise<T>;
type Begin = <T>(operation: Operation<T>, config?: PgTransactionConfig) => Promise<T>;

const dialect = new PgDialect();

class DatabaseSession extends PgRemoteSession<any, any> {
  constructor(run: RemoteCallback, private readonly begin: Begin) { super(run, dialect, undefined); }
  override transaction<T>(operation: Operation<T>, config?: PgTransactionConfig): Promise<T> { return this.begin(operation, config); }
}

class DatabaseTransaction extends PgTransaction<PgRemoteQueryResultHKT, any, any> {
  constructor(run: RemoteCallback, private readonly begin: Begin) { super(dialect, new DatabaseSession(run, begin), undefined); }
  override transaction<T>(operation: Operation<T>): Promise<T> { return this.begin(operation); }
}

class DatabaseHandle extends PgRemoteDatabase<any> {}

/**
 * The most rows one statement binds one by one on `db`. `rawSql` of
 * `@superfunctions/db` 0.4 nests a call per parameter and overflows the stack
 * at between one and two thousand of them. A Drizzle database has no such limit.
 */
export const maxBoundRows = (db: unknown): number => db instanceof DatabaseHandle || db instanceof DatabaseTransaction ? 50 : Infinity;

function postgresSql(database: Pick<MemoryDatabase, 'rawSql'>): RawSqlExecutor {
  const rawSql = database?.rawSql;
  if (rawSql?.dialect !== 'postgres') {
    throw new Error(`MEMORY_DATABASE_UNSUPPORTED: database must be a @superfunctions/db database whose rawSql runs on postgres (found ${rawSql?.dialect ?? 'no rawSql'})`);
  }
  return rawSql;
}

/**
 * Runs Drizzle's statements through `rawSql`, which marks parameters with `?`
 * and takes text, numbers and null. A boolean is written into the statement,
 * and JSON text is bound as text and cast: some drivers would otherwise encode
 * the text of either once more for the type the server reports.
 */
function runOn(rawSql: RawSqlExecutor): RemoteCallback {
  return async (text, params, method, typings) => {
    const values: RawSqlValue[] = [];
    const statement = text.replace(/\$(\d+)/g, (_, position) => {
      const value = params[position - 1];
      if (typeof value === 'boolean') return String(value);
      values.push(value);
      return (typings as string[] | undefined)?.[position - 1] === 'json' ? '?::text::jsonb' : '?';
    });
    const rows = await rawSql.query(statement, values);
    // Drizzle reads the rows of a builder by column position, and those of `execute` by name.
    return { rows: method === 'execute' ? rows : rows.map(row => Object.values(row)) };
  };
}

/**
 * Runs `operation` on an open transaction or savepoint and refuses its
 * statements once it has settled, so late work cannot escape a rollback.
 *
 * `@superfunctions/db` has no nested transactions, so an inner one is a
 * savepoint. Savepoints of one connection form a stack: inner transactions
 * started side by side run one after the other, or rolling one back would undo
 * the others. An inner operation must therefore open its own inner
 * transactions on the handle it was given, not on an outer one, which would
 * wait for it forever.
 */
async function within<T>(run: RemoteCallback, operation: Operation<T>, depth = 1): Promise<T> {
  let open = true;
  let previous: Promise<unknown> = Promise.resolve();
  const guarded: RemoteCallback = async (...statement) => {
    if (!open) throw new Error('MEMORY_TRANSACTION_CLOSED');
    return run(...statement);
  };
  const savepoint = async <R>(inner: Operation<R>): Promise<R> => {
    const name = `memoryfn_${depth}`;
    await guarded(`SAVEPOINT ${name}`, [], 'execute');
    try {
      const result = await within(guarded, inner, depth + 1);
      await guarded(`RELEASE SAVEPOINT ${name}`, [], 'execute');
      return result;
    } catch (error) {
      // The cause is worth more than a failed rollback, which means that the whole transaction is lost.
      await guarded(`ROLLBACK TO SAVEPOINT ${name}`, [], 'execute').catch(() => {});
      throw error;
    }
  };
  const begin: Begin = inner => {
    const result = previous.then(() => savepoint(inner));
    previous = result.catch(() => {});
    return result;
  };
  try {
    return await operation(new DatabaseTransaction(guarded, begin));
  } finally { open = false; }
}

/** A Drizzle handle whose statements and transactions run on `database`. */
export function databaseHandle(database: MemoryDatabase): PostgresJsDatabase<any> {
  const begin: Begin = (operation, config) => database.transaction(
    async trx => within(runOn(postgresSql(trx)), operation),
    config?.isolationLevel && { isolationLevel: config.isolationLevel.replace(' ', '_') as 'read_committed' },
  );
  const session = new DatabaseSession(runOn(postgresSql(database)), begin);
  // PostgresAdapter uses only what every Drizzle Postgres database has.
  return new DatabaseHandle(dialect, session as any, undefined) as unknown as PostgresJsDatabase<any>;
}

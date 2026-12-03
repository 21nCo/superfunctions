import { createRequire } from 'node:module';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { Kysely, PostgresDialect } from 'kysely';
import { describe } from 'vitest';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter, runTransactionConformance } from './index.js';

describe('memory', () => {
  runTransactionConformance(() => memoryAdapter(), { serializable: false });
});

const connectionString = process.env.SUPERFUNCTIONS_DB_TEST_POSTGRES_URL;
if (process.env.SUPERFUNCTIONS_DB_TEST_POSTGRES_REQUIRED === '1' && !connectionString) {
  throw new Error('SUPERFUNCTIONS_DB_TEST_POSTGRES_URL is required for transaction conformance');
}

function createPool() {
  const pgModule = process.env.SUPERFUNCTIONS_DB_TEST_PG_MODULE;
  if (!pgModule) throw new Error('SUPERFUNCTIONS_DB_TEST_PG_MODULE must point to the installed pg module');
  const { Pool }: typeof import('pg') = createRequire(import.meta.url)(pgModule);
  return new Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
  });
}

describe.skipIf(!connectionString)('Kysely/Postgres', () => {
  runTransactionConformance(({ records, reservations }) => {
    const db = new Kysely({ dialect: new PostgresDialect({ pool: createPool() }) });
    return kyselyAdapter({
      db, dialect: 'postgres', schema: { [records]: records, [reservations]: reservations },
    });
  });
});

describe.skipIf(!connectionString)('Drizzle/Postgres', () => {
  runTransactionConformance(async ({ records, reservations }) => {
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const pool = createPool();
    const db = drizzle(pool, { schema: {
      [records]: pgTable(records, {
        id: text('id').primaryKey(),
        revision: integer('revision').notNull(),
      }),
      [reservations]: pgTable(reservations, {
        id: text('id').primaryKey(),
        owner: text('owner').notNull(),
      }),
    } });
    const adapter = drizzleAdapter({ db, dialect: 'postgres' });
    return Object.assign(adapter, { close: () => pool.end() });
  });
});

import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { Kysely, PostgresDialect } from 'kysely';
import { describe } from 'vitest';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter, runTransactionConformance } from './index.js';
import { connectionString, createPool } from '../../test-support/postgres-fixture.js';

describe('memory', () => {
  runTransactionConformance(() => memoryAdapter(), { serializable: false });
});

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
  }, { postgresTransaction: true });
});

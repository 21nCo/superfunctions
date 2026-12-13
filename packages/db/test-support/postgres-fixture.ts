import { createRequire } from 'node:module';

export const connectionString = process.env.SUPERFUNCTIONS_DB_TEST_POSTGRES_URL;
if (process.env.SUPERFUNCTIONS_DB_TEST_POSTGRES_REQUIRED === '1' && !connectionString) {
  throw new Error('SUPERFUNCTIONS_DB_TEST_POSTGRES_URL is required for Postgres conformance');
}

export function createPool(database?: string) {
  const pgModule = process.env.SUPERFUNCTIONS_DB_TEST_PG_MODULE;
  if (!pgModule) throw new Error('SUPERFUNCTIONS_DB_TEST_PG_MODULE must point to the installed pg module');
  const { Pool }: typeof import('pg') = createRequire(import.meta.url)(pgModule);
  const url = database ? new URL(connectionString!) : undefined;
  if (url) url.pathname = `/${database}`;
  return new Pool({
    connectionString: url?.href ?? connectionString,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
  });
}

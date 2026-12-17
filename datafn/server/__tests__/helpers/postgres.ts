import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";

export const postgresUrl = process.env.DATAFN_TEST_POSTGRES_URL;
// The DataFn Postgres Integration workflow sets this so a missing URL fails the suite.
if (!postgresUrl && process.env.DATAFN_TEST_POSTGRES_REQUIRED === "1") {
  throw new Error("DATAFN_TEST_POSTGRES_REQUIRED is set but DATAFN_TEST_POSTGRES_URL is not");
}

export function createPostgresKysely(url: string | undefined, max: number): Kysely<any> {
  return new Kysely({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max }) }),
  });
}

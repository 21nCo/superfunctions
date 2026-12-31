import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Kysely, KyselyPlugin } from 'kysely';
import { generateMigrationStatements } from '../../cli/src/utils/generators.js';
import { createMigrationPlan, diffTables, resolvePhysicalTableName } from '../../cli/src/utils/schema-diff.js';
import { generateDrizzleSchemaFile } from '../../cli/src/utils/schema-generators.js';
import type { Adapter, TableSchema } from '../src/adapter/types.js';

/**
 * The SQL adapters on real servers, for tests of code that writes through them.
 *
 * The tables are those of a generated installation: the Superfunctions CLI
 * writes the migration and the Drizzle schema, so `consumedAt` of `users` is
 * the column `consumed_at` of `<library>_users`. The Kysely and Prisma adapters
 * do not read `fieldName`, so there the names are mapped as an app has to: by a
 * Kysely plugin and by `@map`. The plugin also hands the JSON columns, which the
 * drivers parse, to the JSON text codec of the adapter schema.
 *
 * - SUPERFUNCTIONS_TEST_MYSQL_URL and SUPERFUNCTIONS_TEST_POSTGRES_URL name a
 *   server and its user. On PostgreSQL the user needs CREATEDB; on MySQL all
 *   privileges on databases named `sf_live_%`, DROP included, and the global
 *   PROCESS privilege, to see in `innodb_trx` that a write waits.
 *   A user's first password login to a fresh MySQL 8.4 server needs TLS, which
 *   this fixture does not use: log in once with `mysql --ssl-mode=REQUIRED`.
 * - SUPERFUNCTIONS_TEST_PRISMA_CLI is the path of an installed
 *   `prisma/build/index.js` with `@prisma/client` beside it, both version 6:
 *   Prisma 7 refuses the `url` that the fixture writes into the schema file.
 *
 * Cases without their variables are skipped.
 */
const servers = {
  mysql: process.env.SUPERFUNCTIONS_TEST_MYSQL_URL,
  postgres: process.env.SUPERFUNCTIONS_TEST_POSTGRES_URL
};
const prismaCli = process.env.SUPERFUNCTIONS_TEST_PRISMA_CLI;

export interface LiveSqlCase {
  name: string;
  orm: 'kysely' | 'drizzle' | 'prisma';
  dialect: 'mysql' | 'postgres';
  /** The MySQL driver reports changed rows instead of matched rows. */
  changedRows?: boolean;
  available: boolean;
}

export const liveSqlCases: LiveSqlCase[] = ([
  { name: 'Kysely on MySQL', orm: 'kysely', dialect: 'mysql' },
  { name: 'Kysely on MySQL, driver counts changed rows', orm: 'kysely', dialect: 'mysql', changedRows: true },
  { name: 'Drizzle on MySQL', orm: 'drizzle', dialect: 'mysql' },
  { name: 'Drizzle on MySQL, driver counts changed rows', orm: 'drizzle', dialect: 'mysql', changedRows: true },
  { name: 'Prisma on MySQL', orm: 'prisma', dialect: 'mysql' },
  { name: 'Kysely on PostgreSQL', orm: 'kysely', dialect: 'postgres' },
  { name: 'Drizzle on PostgreSQL', orm: 'drizzle', dialect: 'postgres' },
  { name: 'Prisma on PostgreSQL', orm: 'prisma', dialect: 'postgres' }
] as const).map((entry) => ({ ...entry, available: Boolean(servers[entry.dialect] && (entry.orm !== 'prisma' || prismaCli)) }));

export interface LiveSqlDatabase {
  adapter: Adapter;
  /** Reads and writes rows beside the adapter. */
  db: Kysely<any>;
  /** Drops the database this fixture created, and nothing else. */
  close(): Promise<void>;
}

/** Creates a database with a name of its own, the tables the CLI generates for `library`, and the adapter of `entry` on it. */
export async function openLiveSqlDatabase(
  entry: LiveSqlCase, library: string, schemas: TableSchema[], prepareDdl: (statement: string) => string = (statement) => statement,
  resolveAdapter?: (orm: LiveSqlCase['orm']) => string,
): Promise<LiveSqlDatabase> {
  const mysql = entry.dialect === 'mysql';
  const url = new URL(servers[entry.dialect]!);
  const name = `sf_live_${randomBytes(6).toString('hex')}`;
  const server = await openKysely(entry.dialect, url.href);
  const undo: Array<() => Promise<unknown>> = [() => server.db.destroy()];
  const close = async () => {
    const errors: unknown[] = [];
    // A step that fails, such as the drop, does not keep the others from closing.
    for (const step of undo.splice(0).reverse()) await step().catch((error) => errors.push(error));
    if (errors.length > 0) throw errors[0];
  };
  const { sql } = await import('kysely');
  try {
    // Fails when the name exists, so only a database made here is ever dropped.
    await sql`create database ${sql.id(name)}`.execute(server.db);
    undo.push(async () => {
      // PostgreSQL refuses while the connections of a closed pool are still ending.
      for (let attempt = 0; !mysql && attempt < 100; attempt += 1) {
        const { rows } = await sql`select 1 from pg_stat_activity where datname = ${name}`.execute(server.db);
        if (rows.length === 0) break;
        await new Promise((done) => setTimeout(done, 50));
      }
      await sql`drop database ${sql.id(name)}`.execute(server.db);
    });
    url.pathname = `/${name}`;
    const { db } = await openKysely(entry.dialect, url.href);
    undo.push(() => db.destroy());
    const plan = createMigrationPlan(library, 0, 1, diffTables(schemas, [], library));
    for (const statement of generateMigrationStatements(plan, schemas, entry.dialect).filter(Boolean)) {
      await sql.raw(prepareDdl(statement)).execute(db);
    }

    if (entry.orm === 'prisma') {
      const prisma = await openPrisma(entry.dialect, url.href, library, schemas, undo);
      const { prismaAdapter } = resolveAdapter
        ? await import(/* @vite-ignore */ resolveAdapter('prisma'))
        : await import('../src/adapters/prisma/index.js');
      const modelMap = Object.fromEntries(schemas.map(({ modelName }) => [modelName, modelName]));
      return { db, close, adapter: prismaAdapter({ prisma, provider: mysql ? 'mysql' : 'postgresql', modelMap, adapterSchema: schemas }) };
    }
    const client = await openKysely(entry.dialect, url.href, entry.changedRows);
    if (entry.orm === 'kysely') {
      undo.push(() => client.db.destroy());
      const { kyselyAdapter } = resolveAdapter
        ? await import(/* @vite-ignore */ resolveAdapter('kysely'))
        : await import('../src/adapters/kysely/index.js');
      const schema = Object.fromEntries(schemas.map(({ modelName }) => [modelName, resolvePhysicalTableName(library, modelName)]));
      const named = client.db.withPlugin(await generatedNames(library, schemas));
      const adapterSchema = schemas.map((table) => ({
        ...table,
        fields: Object.fromEntries(Object.entries(table.fields).map(([field, declared]) =>
          [field, declared.type === 'json' ? { ...declared, jsonStorageType: 'json-text' as const } : declared]))
      }));
      return { db, close, adapter: kyselyAdapter({ db: named, dialect: entry.dialect, schema, adapterSchema }) };
    }
    undo.push(() => mysql ? client.pool.promise().end() : client.pool.end());
    const { drizzleAdapter } = resolveAdapter
      ? await import(/* @vite-ignore */ resolveAdapter('drizzle'))
      : await import('../src/adapters/drizzle/index.js');
    const drizzle = await openDrizzle(entry.dialect, client.pool, library, schemas);
    return { db, close, adapter: drizzleAdapter({ db: drizzle, dialect: entry.dialect, adapterSchema: schemas }) };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Maps the field names of the models to the generated columns, table by table, and back. */
async function generatedNames(library: string, schemas: TableSchema[]): Promise<KyselyPlugin> {
  const { CamelCasePlugin } = await import('kysely');
  const columns = new Map<string, string>();
  const fields = new Map<string, Map<string, { field: string; json: boolean }>>();
  for (const { modelName, fields: declared } of schemas) {
    const back = new Map<string, { field: string; json: boolean }>();
    for (const [field, { fieldName = field, type }] of Object.entries(declared)) {
      if ((columns.get(field) ?? fieldName) !== fieldName) throw new Error(`${field} has two column names`);
      columns.set(field, fieldName);
      back.set(fieldName, { field, json: type === 'json' });
    }
    fields.set(resolvePhysicalTableName(library, modelName), back);
  }
  const tableOf = (node: any): string | undefined => {
    if (!node || typeof node !== 'object') return undefined;
    if (node.kind === 'TableNode') return node.table.identifier.name;
    for (const child of Object.values(node)) {
      const table = tableOf(child);
      if (table) return table;
    }
    return undefined;
  };
  const queried = new WeakMap<object, string>();
  return new class extends CamelCasePlugin {
    protected override snakeCase(name: string) { return columns.get(name) ?? name; }
    override transformQuery(args: Parameters<KyselyPlugin['transformQuery']>[0]) {
      const table = tableOf(args.node);
      if (table) queried.set(args.queryId, table);
      return super.transformQuery(args);
    }
    override async transformResult({ queryId, result }: Parameters<KyselyPlugin['transformResult']>[0]) {
      const back = fields.get(queried.get(queryId) ?? '');
      if (!back || !result.rows) return result;
      const rows = result.rows.map((row) => Object.fromEntries(Object.entries(row).map(([column, value]) => {
        const { field, json } = back.get(column) ?? { field: column, json: false };
        return [field, json && value !== null ? JSON.stringify(value) : value];
      })));
      return { ...result, rows };
    }
  }();
}

async function openKysely(dialect: LiveSqlCase['dialect'], url: string, changedRows = false): Promise<{ db: Kysely<any>; pool: any }> {
  const { Kysely, MysqlDialect, PostgresDialect } = await import('kysely');
  if (dialect === 'mysql') {
    const pool = (await import('mysql2')).createPool({
      uri: url, connectionLimit: 4, timezone: 'Z', flags: changedRows ? ['-FOUND_ROWS'] : []
    });
    return { pool, db: new Kysely({ dialect: new MysqlDialect({ pool }) }) };
  }
  const pool = new (await import('pg')).default.Pool({
    connectionString: url, max: 4, connectionTimeoutMillis: 5_000, statement_timeout: 5_000
  });
  return { pool, db: new Kysely({ dialect: new PostgresDialect({ pool }) }) };
}

/** Runs the Drizzle schema file that the CLI writes. */
async function openDrizzle(dialect: LiveSqlCase['dialect'], pool: any, library: string, schemas: TableSchema[]): Promise<any> {
  const core: Record<string, unknown> = dialect === 'mysql' ? await import('drizzle-orm/mysql-core') : await import('drizzle-orm/pg-core');
  const file = generateDrizzleSchemaFile({ version: 1, schemas }, library, library, dialect);
  const body = file.replace(/^import .*$/gm, '').replace(/^export const /gm, 'const ');
  const names = schemas.map(({ modelName }) => modelName);
  const schema = new Function(...Object.keys(core), `${body}\nreturn { ${names.join(', ')} };`)(...Object.values(core));
  return dialect === 'mysql'
    ? (await import('drizzle-orm/mysql2')).drizzle(pool.promise(), { mode: 'default', schema })
    : (await import('drizzle-orm/node-postgres')).drizzle(pool, { schema });
}

async function openPrisma(
  dialect: LiveSqlCase['dialect'], url: string, library: string, schemas: TableSchema[], undo: Array<() => Promise<unknown>>
): Promise<any> {
  const cli = resolve(prismaCli!);
  const directory = await mkdtemp(join(dirname(dirname(dirname(cli))), 'sf-live-client-'));
  undo.push(() => rm(directory, { recursive: true, force: true }));
  const types: Record<string, string> = { date: 'DateTime', datetime: 'DateTime', boolean: 'Boolean', number: 'Int', bigint: 'BigInt', json: 'Json' };
  const models = schemas.map(({ modelName, fields, indexes = [] }) => {
    const lines = Object.entries(fields).map(([name, field]) =>
      `  ${name} ${types[field.type] ?? 'String'}${field.required ? '' : '?'}${name === 'id' ? ' @id' : field.unique ? ' @unique' : ''} @map("${field.fieldName ?? name}")`);
    const keys = indexes.filter(({ unique }) => unique).map(({ name, fields: indexed }) => `  @@unique([${indexed.join(', ')}], map: "${name}")`);
    return `model ${modelName} {\n${[...lines, ...keys, `  @@map("${resolvePhysicalTableName(library, modelName)}")`].join('\n')}\n}`;
  });
  const schemaPath = join(directory, 'schema.prisma');
  await writeFile(schemaPath, [
    'generator client {\n  provider = "prisma-client-js"\n  output = "./client"\n}',
    `datasource db {\n  provider = "${dialect === 'mysql' ? 'mysql' : 'postgresql'}"\n  url = env("SUPERFUNCTIONS_TEST_PRISMA_URL")\n}`,
    ...models
  ].join('\n\n'));
  await promisify(execFile)(process.execPath, [cli, 'generate', '--schema', schemaPath], {
    cwd: directory, timeout: 60_000, env: { ...process.env, PRISMA_GENERATE_SKIP_AUTOINSTALL: 'true', PRISMA_HIDE_UPDATE_MESSAGE: 'true' }
  });
  const { PrismaClient } = await import(/* @vite-ignore */ pathToFileURL(join(directory, 'client/index.js')).href);
  const prisma = new PrismaClient({ datasourceUrl: url });
  undo.push(() => prisma.$disconnect());
  return prisma;
}

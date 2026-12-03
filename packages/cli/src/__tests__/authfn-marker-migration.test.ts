import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMigrations } from '../commands/generate.js';
import { createAdapterFromConfig, type AdapterConnection } from '../utils/adapter-helper.js';
import { OAUTH_MARKER_COLUMN as marker, OAUTH_TOKEN_MODEL as model } from '../utils/authfn-marker-schema.js';

vi.mock('../utils/adapter-helper.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/adapter-helper.js')>(),
  createAdapterFromConfig: vi.fn(),
}));
vi.mock('../utils/discover-packages.js', () => ({
  discoverSuperfunctionsPackages: () => [],
  getSuperfunctionsRegistry: () => ({ authfn: 'authfn' }),
}));
vi.mock('authfn', () => ({
  getSchema: () => ({
    version: 4,
    schemas: [{
      modelName: model,
      fields: {
        id: { type: 'string', required: true, maxLength: 255 },
        [marker]: { type: 'string', maxLength: 255 },
      },
    }],
  }),
}));

const namespace = 'tenant_auth';
const tokenTable = `${namespace}_${model}`;
const unrelatedCheck = `CHECK (length(id) > 0 AND id <> '${marker}')`;
const configuredIndexId = 'é'.repeat(253) + '🗂';

describe('generate-migration AuthFn retirement marker', () => {
  let directory: string;
  let migrations: string;
  let config: string;
  let database: DatabaseSync;
  let close: ReturnType<typeof vi.fn>;
  const readVersion = () => database.prepare(
    'SELECT version FROM _superfunctions_schema_versions WHERE namespace = ?',
  ).get(namespace)?.version;
  const objects = () => database.prepare(
    'SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? ORDER BY name',
  ).all(tokenTable);

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'authfn-marker-migration-'));
    migrations = path.join(directory, 'migrations');
    config = path.join(directory, 'superfunctions.config.json');
    const source = path.join(directory, 'auth.ts');
    fs.writeFileSync(source, `authfn({ namespace: '${namespace}' });`);
    const connectionString = new URL('postgresql://127.0.0.1/test-database');
    connectionString.username = 'test-user';
    connectionString.password = 'test-password';
    fs.writeFileSync(config, JSON.stringify({
      adapter: { type: 'drizzle', drizzle: { connectionString: connectionString.href } },
      libraries: [source],
      migrationsDir: migrations,
    }));
    database = new DatabaseSync(':memory:');
    database.exec(`
      CREATE TABLE _superfunctions_schema_versions (namespace TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT);
      INSERT INTO _superfunctions_schema_versions (namespace, version) VALUES ('${namespace}', 3);
    `);
    close = vi.fn(async () => {});
  });

  afterEach(() => {
    vi.mocked(createAdapterFromConfig).mockReset();
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function createTokens(markerDefinition?: string) {
    database.exec(`CREATE TABLE ${tokenTable} (
      id TEXT NOT NULL PRIMARY KEY ${unrelatedCheck}${markerDefinition ? `, ${marker} ${markerDefinition}` : ''}
    )`);
  }

  function run(dialect: AdapterConnection['dialect'] = 'sqlite', rawConnection: unknown = database, dryRun = false) {
    vi.mocked(createAdapterFromConfig).mockResolvedValueOnce({
      dialect, rawConnection, close,
      adapter: { initialize: async () => {}, getSchemaVersion: async () => readVersion() } as AdapterConnection['adapter'],
    });
    return generateMigrations(config, 'authfn', dryRun);
  }

  async function refuse(reason: RegExp, dialect?: AdapterConnection['dialect'], raw?: unknown, dryRun?: boolean) {
    const before = objects();
    await expect(run(dialect, raw, dryRun)).rejects.toThrow(reason);
    expect(fs.existsSync(migrations)).toBe(false);
    expect(readVersion()).toBe(3);
    expect(objects()).toEqual(before);
    expect(close).toHaveBeenCalledTimes(1);
  }

  function apply() {
    const files = fs.readdirSync(migrations);
    expect(files).toHaveLength(1);
    const sql = fs.readFileSync(path.join(migrations, files[0]!), 'utf8');
    expect(sql).toContain('From version 3 to 4');
    expect(sql).not.toMatch(/^\s*(DROP|ALTER.*DROP)\b/m);
    database.exec(sql);
    return { files, sql };
  }

  function verifyMarkerAndCheck() {
    expect(readVersion()).toBe(4);
    expect(() => database.prepare(`INSERT INTO ${tokenTable} (id) VALUES (?)`).run(marker)).toThrow(/CHECK constraint/);
    database.exec(`INSERT INTO ${tokenTable} (id) VALUES ('test-token')`);
    const markerValue = () => database.prepare(`SELECT ${marker} FROM ${tokenTable}`).get()?.[marker];
    expect(markerValue()).toBeNull();
    database.prepare(`UPDATE ${tokenTable} SET ${marker} = ?`).run(configuredIndexId);
    expect(markerValue()).toBe(configuredIndexId);
  }

  it.each([
    { name: 'marker_index', sql: `CREATE UNIQUE INDEX marker_index ON ${tokenTable}(lower(${marker}))`, reason: /index marker_index/ },
    { name: 'marker_predicate', sql: `CREATE INDEX marker_predicate ON ${tokenTable}(id) WHERE ${marker} IS NOT NULL`, reason: /index marker_predicate/ },
    { name: 'marker_trigger', sql: `CREATE TRIGGER marker_trigger AFTER UPDATE ON ${tokenTable}
      WHEN NEW.${marker} IS NOT NULL BEGIN SELECT RAISE(ABORT, 'test-trigger'); END`, reason: /trigger marker_trigger/ },
    { name: 'derived_index', sql: `ALTER TABLE ${tokenTable} ADD derived TEXT AS (lower([${marker}]));
      ALTER TABLE ${tokenTable} ADD copied TEXT AS (derived);
      CREATE UNIQUE INDEX derived_index ON ${tokenTable}(copied)`, reason: /generated column derived.*generated column copied.*index derived_index/ },
    { name: 'marker_check', sql: `ALTER TABLE ${tokenTable} ADD unrelated TEXT
      CHECK /* test comment */ (length("${marker}") < 10)`, reason: /CHECK unrelated/ },
  ])('refuses a SQLite v4 migration with $name and leaves its catalog intact', async ({ sql, reason }) => {
    createTokens('TEXT');
    database.exec(sql);
    await refuse(reason);
  });

  it('repairs the same SQLite v3 database and applies one migration', async () => {
    createTokens('TEXT');
    database.exec(`
      CREATE INDEX unrelated_index ON ${tokenTable}(id);
      CREATE TRIGGER marker_trigger AFTER UPDATE OF "${marker}" ON ${tokenTable}
        BEGIN SELECT RAISE(ABORT, 'test-trigger'); END
    `);
    await refuse(/trigger marker_trigger/, 'sqlite', database, true);
    database.exec('DROP TRIGGER marker_trigger');
    await run();
    const before = objects();
    const { files } = apply();
    expect(objects()).toEqual(before);
    verifyMarkerAndCheck();
    await run();
    expect(fs.readdirSync(migrations)).toEqual(files);
    expect(close).toHaveBeenCalledTimes(3);
  });

  it('adds the marker to the resolved SQLite table and preserves an unrelated CHECK', async () => {
    createTokens();
    database.exec(`CREATE TEMP TABLE ${tokenTable.toUpperCase()} (id TEXT NOT NULL PRIMARY KEY ${unrelatedCheck})`);
    await run();
    expect(apply().sql).toContain(`ADD COLUMN ${marker} TEXT`);
    verifyMarkerAndCheck();
    expect(database.prepare('SELECT name FROM pragma_table_info(?, ?) WHERE name = ?')
      .get(tokenTable, 'main', marker)).toBeUndefined();
  });

  it.each([
    { existing: true, columnCharset: 'latin1', tableCharset: 'utf8mb4', safe: false },
    { existing: true, columnCharset: 'utf8mb4', tableCharset: 'latin1', safe: true },
    { existing: false, columnCharset: null, tableCharset: 'utf8mb3', safe: false },
    { existing: false, columnCharset: null, tableCharset: 'utf8mb4', safe: true },
  ])('uses MySQL column $columnCharset and table $tableCharset charset metadata', async ({
    existing, columnCharset, tableCharset, safe,
  }) => {
    createTokens(existing ? 'VARCHAR(255)' : undefined);
    const raw = mysqlFixture({ existing, columnCharset, tableCharset });
    if (!safe) {
      await refuse(/effective MySQL character set/, 'mysql', raw);
      return;
    }
    await run('mysql', raw);
    const { sql } = apply(); // Execute the shared ADD COLUMN and version SQL against the fixture.
    expect(sql.includes(`ADD COLUMN ${marker}`)).toBe(!existing);
    verifyMarkerAndCheck();
  });

  it.each([
    { description: 'a marker CHECK', options: { checkClause: `length(\`${marker}\`) < 16` }, reason: /CHECK test-check/ },
    { description: 'unreadable trigger metadata', options: { triggerGrant: false }, reason: /TRIGGER privilege/ },
  ])('refuses MySQL advancement with $description', async ({ options, reason }) => {
    createTokens('VARCHAR(255)');
    const raw = mysqlFixture({
      existing: true, columnCharset: 'utf8mb4', tableCharset: 'utf8mb4', ...options,
    });
    await refuse(reason, 'mysql', raw);
  });

  it('checks the database default charset when planning a new MySQL token table', async () => {
    const raw = mysqlFixture({
      existing: false, columnCharset: null, tableCharset: 'utf8mb4',
      tableAbsent: true, databaseCharset: 'latin1',
    });
    await refuse(/effective MySQL character set.*latin1/, 'mysql', raw);
  });

  it.each([
    { kind: 'index', name: 'resolved_expression_index', columns: [marker] },
    { kind: 'generated column', name: 'resolved_generation', columns: [marker] },
    { kind: 'trigger', name: 'resolved_trigger', columns: null },
  ])('refuses PostgreSQL $kind metadata from the table that shadows public', async (dependency) => {
    createTokens('TEXT');
    const raw = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('to_regclass')) {
          expect(params).toEqual([tokenTable, marker]);
          return { rows: [{ oid: 15, schema: 'tenant', relkind: 'r', has_marker: true }] };
        }
        if (sql.includes('WITH objects')) {
          expect(params).toEqual([15]);
          return { rows: [dependency] };
        }
        if (sql.includes('information_schema.tables')) return { rows: [{ table_name: tokenTable }] };
        if (sql.includes('information_schema.columns')) return {
          rows: [{ column_name: params[0] === 'public' ? 'id' : marker, data_type: 'text', is_nullable: 'YES', column_default: null }],
        };
        if (sql.includes('FROM pg_indexes')) return { rows: [] };
        throw new Error(`Unexpected PostgreSQL catalog query: ${sql}`);
      },
    };
    await refuse(new RegExp(dependency.name), 'postgres', raw);
  });
});

function mysqlFixture({
  existing, columnCharset, tableCharset, triggerGrant = true, checkClause = unrelatedCheck.slice(7, -1),
  tableAbsent = false, databaseCharset = 'utf8mb4',
}: {
  existing: boolean; columnCharset: string | null; tableCharset: string;
  triggerGrant?: boolean; checkClause?: string; tableAbsent?: boolean; databaseCharset?: string;
}) {
  return {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('SELECT DATABASE() AS database_name')) return [[{ database_name: 'test-database' }]];
      if (sql.includes('@@innodb_page_size')) return [[{ page_size: 16_384, server_version: '8.0.39' }]];
      if (sql.includes('AS case_mode')) return [[{ case_mode: 1, sql_mode: '', database_charset: databaseCharset }]];
      if (sql.includes('TABLE_TYPE AS type')) {
        expect(params).toEqual([tokenTable]);
        return [tableAbsent ? [] : [{ name: tokenTable, type: 'BASE TABLE' }]];
      }
      if (sql.startsWith('SHOW CREATE TABLE')) {
        if (tableAbsent) throw Object.assign(new Error('test table does not exist'), { code: 'ER_NO_SUCH_TABLE' });
        return [[{ 'Create Table': `CREATE TABLE ${tokenTable} (id varchar(255))` }]];
      }
      if (sql.startsWith('SHOW GRANTS')) {
        const privilege = triggerGrant ? 'TRIGGER' : 'SELECT';
        return [[{ Grants: `GRANT ${privilege} ON \`test-database\`.* TO 'test-user'@'localhost'` }]];
      }
      if (sql.includes('information_schema.TABLES')) return [
        tableAbsent ? [] : [{ table_name: tokenTable, character_set_name: tableCharset }],
      ];
      if (sql.includes('information_schema.COLUMNS')) return [
        (existing ? ['id', marker] : ['id']).map((column) => ({
          column_name: column, data_type: 'varchar', column_type: 'varchar(255)', character_maximum_length: 255,
          character_set_name: column === marker ? columnCharset : tableCharset,
          is_nullable: column === marker ? 'YES' : 'NO', column_default: null,
          column_key: column === 'id' ? 'PRI' : '',
        })),
      ];
      if (sql.includes('JOIN information_schema.CHECK_CONSTRAINTS')) return [[{ name: 'test-check', clause: checkClause }]];
      if (sql.includes('information_schema.TABLE_CONSTRAINTS')) return [[{ name: 'test-check' }]];
      if (['KEY_COLUMN_USAGE', 'STATISTICS', 'TRIGGERS'].some((catalog) => sql.includes(`information_schema.${catalog}`))) return [[]];
      throw new Error(`Unexpected MySQL catalog query: ${sql}`);
    },
  };
}

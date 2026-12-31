import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TableSchema } from '@superfunctions/db';
import { AUTHFN_SCHEMA_VERSION, createCoreTables } from '../../../../authfn/core/src/schema.js';
import { createOAuthProviderSchema } from '../../../../authfn/oauth-provider/src/store.js';
import { integer, pgSchema, pgTable, text } from 'drizzle-orm/pg-core';
import { integer as sqliteInteger, sqliteTable, text as sqliteText } from 'drizzle-orm/sqlite-core';
import { drizzle as sqliteDrizzle } from 'drizzle-orm/better-sqlite3';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import Database from 'better-sqlite3';
import { DatabaseSync } from 'node:sqlite';
import { FileMigrationProvider, Kysely, Migrator, PostgresDialect, type KyselyPlugin } from 'kysely';
import { createPendingMigration } from '../commands/generate.js';
import type { AdapterConfig } from '../index.js';
import { postgresHistoryReceiptComment, postgresHistoryReceiptTable, type DatabaseTable } from '../utils/introspection.js';
import {
  incomingForeignKey, markerColumn, postgresMarkerFixture, tokenIndex, tokenSchema, tokenTable,
} from '../../test/helpers/postgres-marker-fixture.mjs';

const authFnTables = [
  {
    modelName: 'users',
    fields: {
      id: { type: 'string', required: true, fieldName: 'id', maxLength: 767 },
      primaryEmail: { type: 'string', required: false, fieldName: 'primary_email', maxLength: 255 },
    },
  },
  {
    modelName: 'sessions',
    fields: {
      id: { type: 'string', required: true, fieldName: 'id', maxLength: 255 },
      userId: { type: 'string', required: true, fieldName: 'user_id', maxLength: 767 },
    },
  },
] as unknown as TableSchema[];

const authFnApiKeyTable = {
  modelName: 'api_keys',
  fields: {
    id: { type: 'string', required: true, fieldName: 'id', maxLength: 255 },
    userId: { type: 'string', required: false, fieldName: 'user_id', maxLength: 767 },
    secretHash: { type: 'string', required: true, fieldName: 'secret_hash', maxLength: 255 },
    createdAt: {
      type: 'date',
      required: true,
      fieldName: 'created_at',
      dateStorageType: 'timestamptz',
    },
  },
  indexes: [{
    name: 'idx_authfn_api_keys_user_id_created_at',
    fields: ['userId', 'createdAt'],
  }],
} as unknown as TableSchema;

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
const trackerName = '_superfunctions_schema_versions';
let postgresAdapter: AdapterConfig | undefined;
vi.mock('../utils/config.js', async (importOriginal) => {
  const config = await importOriginal<typeof import('../utils/config.js')>();
  return {
    ...config,
    async loadConfig(file: string) {
      const loaded = await config.loadConfig(file);
      return loaded && postgresAdapter ? { ...loaded, adapter: postgresAdapter } : loaded;
    },
  };
});

vi.mock('../utils/adapter-helper.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/adapter-helper.js')>(),
  createAdapterFromConfig: connect,
}));
vi.mock('../utils/discover-packages.js', async (importOriginal) => {
  const discovery = await importOriginal<typeof import('../utils/discover-packages.js')>();
  return {
    ...discovery,
    getSuperfunctionsRegistry: (cwd: string) => ({
      ...discovery.getSuperfunctionsRegistry(cwd),
      plugFn: { libraryName: 'plugfn', packageName: 'plugfn' },
    }),
  };
});
let authFnCliTables: TableSchema[];
let plugFnCliTables: TableSchema[];
let authFnTargetVersion: number;
let plugFnTargetVersion: number;
vi.mock('authfn', () => ({
  get AUTHFN_SCHEMA_VERSION() { return authFnTargetVersion; },
  getSchema: ({ plugins }: { plugins?: unknown[] }) => {
    if (plugins?.some((plugin) => plugin == null)) throw new Error('Cannot read plugin schema');
    return { version: authFnTargetVersion, schemas: authFnCliTables };
  },
}));
vi.mock('plugfn', () => ({ getSchema: () => ({ version: plugFnTargetVersion, schemas: plugFnCliTables }) }));

function column(
  dialect: 'postgres' | 'mysql' | 'sqlite',
  tableName: string,
  columnName: string,
  primary = false,
) {
  return {
    dialect,
    tableName,
    columnName,
    dataType: 'text',
    maxLength: dialect === 'mysql' ? 65_535 : null,
    isNullable: false,
    defaultValue: null,
    isPrimaryKey: primary,
    isUnique: primary,
  };
}

function currentAuthFnTables(
  dialect: 'postgres' | 'mysql' | 'sqlite',
  namespace = 'authfn',
): DatabaseTable[] {
  const usersTable = `${namespace}_users`;
  const sessionsTable = `${namespace}_sessions`;
  const primaryEmail = column(dialect, usersTable, 'primary_email');
  primaryEmail.isNullable = true;
  const foreignKey = {
    name: `${sessionsTable}_user_id_fk`,
    type: 'FOREIGN KEY' as const,
    tableName: sessionsTable,
    columns: ['user_id'],
    referencedTable: usersTable,
    referencedColumns: ['id'],
  };
  return [
    {
      name: usersTable,
      columns: [column(dialect, usersTable, 'id', true), primaryEmail],
      indexes: [{
        name: 'PRIMARY',
        tableName: usersTable,
        columns: ['id'],
        isUnique: true,
      }],
      constraints: [
        {
          name: 'PRIMARY',
          type: 'PRIMARY KEY',
          tableName: usersTable,
          columns: ['id'],
        },
        foreignKey,
      ],
    },
    {
      name: sessionsTable,
      columns: [
        column(dialect, sessionsTable, 'id', true),
        column(dialect, sessionsTable, 'user_id'),
      ],
      indexes: [{
        name: 'PRIMARY',
        tableName: sessionsTable,
        columns: ['id'],
        isUnique: true,
      }],
      constraints: [
        {
          name: 'PRIMARY',
          type: 'PRIMARY KEY',
          tableName: sessionsTable,
          columns: ['id'],
        },
        foreignKey,
      ],
    },
  ];
}

describe('generate-migration AuthFn v4 preflight', () => {
  const authNamespace = 'tenant_auth';
  const initialize = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const refusalDiagnostic = /AuthFn v4 token-table upgrade is unsupported on MySQL.*AUTH-67/;
  const missingTracker = Object.assign(new Error('test version tracker table is missing'), {
    code: 'ER_NO_SUCH_TABLE',
  });
  const permissionDenied = Object.assign(new Error('test version tracker read denied'), {
    code: 'ER_TABLEACCESS_DENIED_ERROR',
  });
  let authVersion: number;
  const getSchemaVersion = vi.fn(async (namespace: string) => namespace === authNamespace ? authVersion : 1);
  const query = vi.fn(async (sql: string) => sql === 'SELECT DATABASE() AS database_name'
    ? [[{ database_name: 'test_database' }]]
    : [[]]);
  let testDir: string;
  let configPath: string;
  let librariesPath: string;
  let migrationsDir: string;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    postgresAdapter = undefined;
    authFnCliTables = authFnTables;
    authFnTargetVersion = 4;
    plugFnTargetVersion = 2;
    plugFnCliTables = [];
    authVersion = 3;
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'authfn-migration-'));
    configPath = path.join(testDir, 'superfunctions.config.json');
    librariesPath = path.join(testDir, 'libraries.ts');
    migrationsDir = path.join(testDir, 'migrations');
    fs.writeFileSync(configPath, JSON.stringify({
      adapter: { type: 'drizzle' },
      libraries: [librariesPath],
      migrationsDir,
    }));
    connect.mockResolvedValue({
      dialect: 'mysql',
      adapter: { initialize, getSchemaVersion },
      rawConnection: { query },
      close,
    });
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  async function runCli({
    mixed, authFirst = false, args = [], extraAuthConfig = [], indexId, setup = '', authCall, plugNamespace,
  }: {
    mixed: boolean;
    authFirst?: boolean;
    args?: string[];
    extraAuthConfig?: string[];
    indexId?: string;
    setup?: string;
    authCall?: string;
    plugNamespace?: string;
  }) {
    const properties = [`namespace: '${authNamespace}'`, ...extraAuthConfig];
    if (indexId !== undefined) properties.push(`credentialPlacement: { indexId: ${JSON.stringify(indexId)} }`);
    const authInit = authCall ?? `authfn({ ${properties.join(', ')} });`;
    const inits = mixed ? [`plugFn(${JSON.stringify({ namespace: plugNamespace })});`, authInit] : [authInit];
    fs.writeFileSync(librariesPath, [setup, ...(authFirst ? inits.reverse() : inits)].join('\n'));
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Await the real command's asynchronous action while keeping the CLI in this fixture process.
    vi.resetModules();
    let completion: Promise<Command> | undefined;
    const parse = vi.spyOn(Command.prototype, 'parse').mockImplementation(function (this: Command) {
      completion = this.parseAsync(['generate-migration', '--config', configPath, ...args], { from: 'user' });
      return this;
    });
    try {
      await import('../cli.js');
      expect(completion).toBeDefined();
      await completion;
      return {
        stdout: stdout.mock.calls.flat().join('\n'),
        stderr: stderr.mock.calls.flat().join('\n'),
      };
    } finally {
      parse.mockRestore();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }

  it.each([
    { scenario: 'a standalone migration', mixed: false, dryRun: false },
    { scenario: 'a standalone dry run', mixed: false, dryRun: true },
    { scenario: 'a mixed-library migration', mixed: true, dryRun: false },
    { scenario: 'a mixed-library dry run', mixed: true, dryRun: true },
    { scenario: 'a disconnect failure after refusal', mixed: false, dryRun: false, closeFails: true },
    { scenario: 'a missing tracker table', mixed: false, dryRun: false, readFailure: missingTracker },
    {
      scenario: 'a rejected tracker read',
      mixed: false,
      dryRun: false,
      readFailure: permissionDenied,
      diagnostic: /test version tracker read denied/,
    },
  ])('stops before planning with $scenario', async ({
    mixed, dryRun, closeFails, readFailure, diagnostic = refusalDiagnostic,
  }) => {
    if (closeFails) close.mockRejectedValueOnce(new Error('test disconnect failure'));
    if (readFailure) getSchemaVersion.mockRejectedValueOnce(readFailure);
    const existingFile = path.join(migrationsDir, 'existing.sql');
    if (mixed) {
      fs.mkdirSync(migrationsDir);
      fs.writeFileSync(existingFile, '-- existing migration\n');
    }

    const { stdout, stderr } = await runCli({ mixed, args: dryRun ? ['--dry-run'] : [] });

    expect(process.exitCode).toBe(1);
    expect(stderr).toMatch(diagnostic);
    if (readFailure === permissionDenied) expect(stderr).not.toMatch(refusalDiagnostic);
    if (closeFails) expect(stderr).toMatch(/Failed to close database connection:\s+test disconnect failure/);
    expect(stdout).not.toMatch(/Generated:|File:|From version|(?:CREATE|ALTER|DROP) TABLE|Writing migration/);
    expect(getSchemaVersion.mock.calls).toEqual([[authNamespace]]);
    expect(query).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    if (mixed) {
      expect(stdout).toContain('Processing plugfn');
      expect(fs.readdirSync(migrationsDir)).toEqual(['existing.sql']);
      expect(fs.readFileSync(existingFile, 'utf8')).toBe('-- existing migration\n');
    } else {
      expect(fs.existsSync(migrationsDir)).toBe(false);
    }
  });

  it.each([
    { scenario: 'already at v4', current: 4, args: ['--dry-run'], namespaces: ['plugfn', authNamespace] },
    { scenario: 'filtered to PlugFn', current: 3, args: ['plugfn', '--dry-run'], namespaces: ['plugfn'] },
    {
      scenario: 'disconnect fails after planning',
      current: 4,
      args: ['--dry-run'],
      namespaces: ['plugfn', authNamespace],
      closeFails: true,
    },
  ])('plans the unrelated migration when $scenario', async ({ current, args, namespaces, closeFails }) => {
    authVersion = current;
    if (closeFails) close.mockRejectedValueOnce(new Error('test disconnect failure'));

    const { stdout, stderr } = await runCli({ mixed: true, args });

    expect(process.exitCode).toBe(closeFails ? 1 : undefined);
    expect(stderr).toBe(closeFails ? '❌ Error:\ntest disconnect failure' : '');
    expect(stdout).toMatch(/File: \d+_plugfn_v2\.sql/);
    expect(stdout).toContain('-- From version 1 to 2');
    expect(getSchemaVersion.mock.calls.map(([namespace]) => namespace).sort()).toEqual(namespaces);
    expect(query).toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(migrationsDir)).toBe(false);
  });

  it('surfaces a disconnect error after an early return with no valid schemas', async () => {
    close.mockRejectedValueOnce(new Error('test disconnect failure'));
    const { stdout, stderr } = await runCli({ mixed: false, authCall: 'authfn(importedConfig);' });
    expect(stdout).toContain('No valid schemas generated');
    expect(stderr).toContain('❌ Error:\ntest disconnect failure');
    expect(close).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  describe('SQLite AuthFn v4 upgrade target', () => {
    const sqliteToken = sqliteTable(tokenTable, { id: sqliteText('id').primaryKey() });
    const sqliteTracker = sqliteTable(trackerName, { namespace: sqliteText('namespace').primaryKey(), version: sqliteInteger('version') });

    function sqliteFixture({ version = 3, adapterSeesTracker = true, filename = ':memory:' } = {}) {
      const db = new DatabaseSync(filename);
      if (version > 0) {
        db.exec(`CREATE TABLE ${trackerName} (namespace TEXT PRIMARY KEY, version INTEGER, updated_at TEXT);
          INSERT INTO ${trackerName} (namespace, version) VALUES ('${authNamespace}', ${version});
          CREATE TABLE ${tokenTable} (id TEXT NOT NULL PRIMARY KEY, grant_id TEXT, legacy_id TEXT);`);
      }
      const tracked = () => db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(trackerName);
      const read = () => tracked()
        ? Number(db.prepare(`SELECT version FROM ${trackerName} WHERE namespace = ?`).get(authNamespace)?.version ?? 0) : 0;
      authFnCliTables = [tokenSchema];
      postgresAdapter = {
        type: 'drizzle',
        drizzle: { dialect: 'sqlite', schema: { oauth_provider_tokens: sqliteToken }, schemaVersionsTable: sqliteTracker },
      };
      connect.mockResolvedValue({
        dialect: 'sqlite',
        adapter: { initialize, getSchemaVersion: async (namespace: string) => namespace === authNamespace && adapterSeesTracker ? read() : 0 },
        // better-sqlite3's Database has prepare() but no all().
        rawConnection: { prepare: (sql: string) => db.prepare(sql) },
        close,
      });
      return { db, read, catalog: () => JSON.stringify(db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all()) };
    }

    it.each([
      { scenario: 'a v3 tracker row hidden from the adapter', adapterSeesTracker: false, diagnostic: /records v3, but the adapter reads v0/ },
      { scenario: 'a TEMP shadow of the token table', setup: `CREATE TEMP TABLE ${tokenTable} (id TEXT)`, diagnostic: /TEMP table temp\.\S+ shadows the token table/ },
      { scenario: 'a Drizzle registry without the token key', registry: {}, diagnostic: /missing physical mapping for oauth_provider_tokens/ },
    ])('refuses $scenario with no files and no dry-run content', async ({ adapterSeesTracker, setup, registry, diagnostic }) => {
      const { db, read, catalog } = sqliteFixture({ adapterSeesTracker });
      try {
        if (setup) db.exec(setup);
        if (registry && postgresAdapter?.drizzle) postgresAdapter.drizzle.schema = registry;
        const before = catalog();
        for (const args of [[], ['--dry-run']]) {
          const { stdout, stderr } = await runCli({ mixed: false, args });
          expect(process.exitCode).toBe(1);
          expect(stderr).toMatch(diagnostic);
          expect(stdout).not.toMatch(/Generated:|File:|From version|Writing migration|Introspecting/);
          expect(fs.existsSync(migrationsDir)).toBe(false);
          expect(read()).toBe(3);
          expect(catalog()).toBe(before);
          process.exitCode = undefined;
        }
      } finally {
        db.close();
      }
    });

    it('generates the verified v3-to-v4 upgrade, previews it in a dry run, and the file applies once', async () => {
      const { db, read } = sqliteFixture();
      try {
        // Generic introspection reads every table, including one whose name needs quoting.
        db.exec('CREATE TABLE "test order-items" (id TEXT)');
        const preview = await runCli({ mixed: false, args: ['--dry-run'] });
        expect(preview.stderr).toBe('');
        expect(process.exitCode).toBeUndefined();
        expect(preview.stdout).toContain('File: ');
        expect(preview.stdout).toContain('SAVEPOINT superfunctions_authfn_v4;');
        expect(fs.existsSync(migrationsDir)).toBe(false);
        expect(read()).toBe(3);

        const { stdout, stderr } = await runCli({ mixed: false });
        expect(stderr).toBe('');
        expect(stdout).toContain('migration runner, which stops on the first error');
        const files = fs.readdirSync(migrationsDir);
        expect(files).toHaveLength(1);
        const content = fs.readFileSync(path.join(migrationsDir, files[0]), 'utf8');
        expect(content).toContain('--> statement-breakpoint');
        db.exec(content);
        expect(read()).toBe(4);
        expect(db.prepare('SELECT 1 FROM pragma_table_xinfo(?) WHERE name = ?').get(tokenTable, 'placement_retired_index_id')).toBeTruthy();
        expect(() => db.exec(content)).toThrow(/AuthFn SQLite migration verification failed/);
        expect(read()).toBe(4);
      } finally {
        db.close();
      }
    });

    it.each([
      { scenario: 'a trigger on the token table', setup: `CREATE TRIGGER test_trigger AFTER UPDATE ON ${tokenTable} BEGIN SELECT 1; END`,
        diagnostic: /trigger main\.test_trigger is on the affected table/ },
      { scenario: 'a sibling library that changes the token table', plugNamespace: 'tenant_auth_oauth',
        diagnostic: /pending migration of tenant_auth_oauth also changes tenant_auth_oauth_provider_tokens/ },
      { scenario: 'a sibling library that writes the same tracker row', plugNamespace: 'TENANT_AUTH',
        diagnostic: /pending migration of TENANT_AUTH writes the same tracker row/ },
      { scenario: 'unresolved AuthFn plugins beside another library', plugNamespace: 'test_other',
        extraAuthConfig: ['plugins: authFnPlugins(authFnPasswordPlugin())'], diagnostic: /plugin declarations \(authFnPasswordPlugin\).*AUTH-68/ },
      { scenario: 'a plugin list the schema generator cannot read beside another library', plugNamespace: 'test_other',
        setup: 'const plugins = []; export { plugins };', extraAuthConfig: ['plugins'], diagnostic: /plugin declarations \(plugins\).*AUTH-68/ },
    ])('refuses the verified upgrade with $scenario before any file or dry-run content', async ({ setup, plugNamespace, extraAuthConfig, diagnostic }) => {
      const { db, read, catalog } = sqliteFixture();
      try {
        const librarySetup = setup?.startsWith('CREATE') ? undefined : setup;
        if (setup && !librarySetup) db.exec(setup);
        // On the token table's name, this sibling adds a column: executable DDL on an affected table.
        if (plugNamespace) plugFnCliTables = [{ modelName: 'provider_tokens', fields: { id: { type: 'string', required: true }, test_extra: { type: 'string' } } }];
        const before = catalog();
        for (const args of [[], ['--dry-run']]) {
          const { stdout, stderr } = await runCli({ mixed: Boolean(plugNamespace), plugNamespace, args, extraAuthConfig, setup: librarySetup });
          expect(process.exitCode).toBe(1);
          expect(stderr).toMatch(diagnostic);
          expect(stdout).not.toMatch(/Generated:|File:|From version|Writing migration|SAVEPOINT/);
          expect(fs.existsSync(migrationsDir)).toBe(false);
          expect(read()).toBe(3);
          expect(catalog()).toBe(before);
          process.exitCode = undefined;
        }
      } finally {
        db.close();
      }
    });

    it('generates the fresh-install migration for a genuine fresh install', async () => {
      const { db, read } = sqliteFixture({ version: 0 });
      try {
        const { stdout, stderr } = await runCli({ mixed: false });
        expect(stderr).toBe('');
        expect(process.exitCode).toBeUndefined();
        expect(stdout).toContain('Current version: not installed');
        const files = fs.readdirSync(migrationsDir);
        expect(files).toHaveLength(1);
        const content = fs.readFileSync(path.join(migrationsDir, files[0]), 'utf8');
        expect(content).toContain(`CREATE TABLE IF NOT EXISTS ${tokenTable} (`);
        db.exec(`CREATE TABLE ${trackerName} (namespace TEXT PRIMARY KEY, version INTEGER, updated_at TEXT)`);
        db.exec(content);
        expect(read()).toBe(4);
      } finally {
        db.close();
      }
    });

    const createTracker = `CREATE TABLE ${trackerName} (namespace TEXT PRIMARY KEY, version INTEGER, updated_at TEXT)`;

    async function withRealSQLite(
      table: NonNullable<AdapterConfig['drizzle']>['schemaVersionsTable'],
      run: (driver: Database.Database, adapter: ReturnType<typeof drizzleAdapter>) => Promise<void>,
    ) {
      const filename = path.join(testDir, 'fresh.sqlite');
      const { db } = sqliteFixture({ version: 0, filename });
      db.close();
      const driver = new Database(filename, { fileMustExist: true });
      try {
        postgresAdapter!.drizzle!.schemaVersionsTable = table;
        const adapter = drizzleAdapter({ db: sqliteDrizzle(driver), dialect: 'sqlite', schemaVersionsTable: table });
        connect.mockResolvedValue({ adapter, dialect: 'sqlite', rawConnection: driver, close });
        await run(driver, adapter);
      } finally {
        driver.close();
      }
    }

    it('generates on a real SQLite connection without a configured tracker', () =>
      withRealSQLite(undefined, async (driver) => {
        const { stdout, stderr } = await runCli({ mixed: false });
        expect(stderr).toBe('');
        expect(stdout).toContain('Current version: not installed');
        expect(fs.readdirSync(migrationsDir)).toEqual([expect.stringMatching(/_tenant_auth_v4\.sql$/)]);
        expect(driver.prepare('SELECT name FROM sqlite_schema').all()).toEqual([]);
      }));

    it('refuses two fresh AuthFn namespaces with colliding indexes without a configured tracker', () =>
      withRealSQLite(undefined, async (driver) => {
        authFnCliTables = createCoreTables();
        const { stderr } = await runCli({ mixed: false, setup: "authfn({ namespace: 'second_auth' });" });
        expect(stderr).toMatch(/index idx_authfn_users_primary_email.*conflicts with a pending claim/);
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
        expect(driver.prepare('SELECT name FROM sqlite_schema').all()).toEqual([]);
      }));

    async function generateDefaultSQLiteMigration() {
      const { stderr } = await runCli({ mixed: false });
      expect(stderr).toBe('');
      expect(process.exitCode).toBeUndefined();
      const files = fs.readdirSync(migrationsDir);
      expect(files).toEqual(['1700000000000_tenant_auth_v4.sql']);
      const file = path.join(migrationsDir, files[0]);
      const sql = fs.readFileSync(file, 'utf8');
      fs.unlinkSync(file);
      const digest = createHash('sha256').update(JSON.stringify([files[0], sql])).digest('hex');
      return { sql, digest };
    }

    it('preserves single-namespace default SQLite migration output on new and existing AuthFn databases', () =>
      withRealSQLite(undefined, async (driver) => {
        authFnCliTables = createCoreTables();
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

        const fresh = await generateDefaultSQLiteMigration();
        driver.exec(createTracker);
        driver.exec(fresh.sql);
        // Without a configured tracker the adapter reads zero. Keep the AuthFn tables and model an untracked install.
        driver.exec(`DELETE FROM ${trackerName}`);
        const existing = await generateDefaultSQLiteMigration();
        // Digests capture the filename and exact migration bytes produced on dev.
        expect([fresh.digest, existing.digest]).toEqual([
          'd54d2dc228b58728dbd493c8d60ebfad3edf2bf4c49e6bb113ae763e1c91cc3f',
          '9637abcca115b7e182334568151227e8ea163b1e3f339cb6d0697b243a212062',
        ]);
      }));

    it('keeps the default SQLite migration for an existing AuthFn table with ASCII case differences', () =>
      withRealSQLite(undefined, async (driver) => {
        authFnCliTables = createCoreTables();
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        const { sql } = await generateDefaultSQLiteMigration();
        driver.exec(createTracker);
        driver.exec(sql.replaceAll('tenant_auth_users', 'TENANT_AUTH_USERS'));
        driver.exec(`DELETE FROM ${trackerName};
          INSERT INTO TENANT_AUTH_USERS (id, created_at, updated_at) VALUES ('test-user', 0, 0)`);
        const catalog = driver.prepare('SELECT * FROM sqlite_schema ORDER BY name');
        const before = catalog.all();

        const first = await generateDefaultSQLiteMigration();
        expect(first.digest).toBe('93b85e2ea56da92b8eb8a058d68cebeb8cc3096a344b91ea49729e4916117a61');
        expect(await generateDefaultSQLiteMigration()).toEqual(first);
        expect(catalog.all()).toEqual(before);

        driver.exec(first.sql);
        expect(catalog.all()).toEqual(before);
        expect(driver.prepare('SELECT id FROM TENANT_AUTH_USERS').all()).toEqual([{ id: 'test-user' }]);
      }));

    it.each([
      { scenario: 'a non-unique index', kind: 'INDEX', keys: 'primary_email, id' },
      { scenario: 'different index columns', kind: 'UNIQUE INDEX', keys: 'primary_email' },
      { scenario: 'reordered index columns', kind: 'UNIQUE INDEX', keys: 'id, primary_email' },
      { scenario: 'a partial index', kind: 'UNIQUE INDEX', keys: 'primary_email, id', predicate: ' WHERE primary_email IS NOT NULL' },
    ])('refuses $scenario on a case-only SQLite table', ({ kind, keys, predicate = '' }) =>
      withRealSQLite(undefined, async (driver) => {
        authFnCliTables = [{
          ...authFnTables[0],
          indexes: [{ name: 'idx_authfn_users_primary_email', fields: ['primaryEmail', 'id'], unique: true }],
        }];
        driver.exec(`${createTracker};
          CREATE TABLE TENANT_AUTH_USERS (id TEXT PRIMARY KEY, primary_email TEXT);
          INSERT INTO TENANT_AUTH_USERS VALUES ('test-user', 'test@example.test');
          CREATE ${kind} IDX_AUTHFN_USERS_PRIMARY_EMAIL ON TENANT_AUTH_USERS (${keys})${predicate}`);
        const catalog = driver.prepare('SELECT * FROM sqlite_schema ORDER BY name');
        const before = catalog.all();

        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toContain('IDX_AUTHFN_USERS_PRIMARY_EMAIL on TENANT_AUTH_USERS must be unique on (primary_email, id) with no WHERE clause');
        expect(stderr).toContain('The AuthFn version is not recorded');
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
        expect(catalog.all()).toEqual(before);
        expect(driver.prepare('SELECT id FROM TENANT_AUTH_USERS').all()).toEqual([{ id: 'test-user' }]);
        expect(driver.prepare(`SELECT * FROM ${trackerName}`).all()).toEqual([]);
      }));

    it('refuses a case-only AuthFn table missing a required column even without indexes', () =>
      withRealSQLite(undefined, async (driver) => {
        authFnCliTables = [authFnTables[1]];
        driver.exec('CREATE TABLE TENANT_AUTH_SESSIONS (id TEXT PRIMARY KEY)');
        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toMatch(/TENANT_AUTH_SESSIONS.*missing required column user_id/);
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
      }));

    it('refuses a mismatched fresh AuthFn table mapping on default SQLite', () =>
      withRealSQLite(undefined, async () => {
        postgresAdapter!.drizzle!.schema = {
          oauth_provider_tokens: sqliteTable('test_custom_tokens', { id: sqliteText('id') }),
        };
        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toMatch(/oauth_provider_tokens to table test_custom_tokens.*tenant_auth_oauth_provider_tokens/);
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
      }));

    it.each([false, true])('refuses two claims for the same existing SQLite table with a sibling namespace = %s', (mixed) =>
      withRealSQLite(undefined, async (driver) => {
        authFnCliTables = authFnTables;
        if (mixed) plugFnCliTables = [{ ...authFnTables[0], modelName: 'auth_users' }];
        else authFnCliTables = [...authFnCliTables, { ...authFnTables[0], modelName: 'tenant_auth_users' }];
        driver.exec('CREATE TABLE TENANT_AUTH_USERS (id TEXT PRIMARY KEY, primary_email TEXT)');
        const catalog = driver.prepare('SELECT * FROM sqlite_schema ORDER BY name');
        const before = catalog.all();
        const { stderr } = await runCli({ mixed, plugNamespace: 'tenant' });
        expect(stderr).toMatch(/table tenant_auth_users.*conflicts with.*(?:existing table|pending claim)/);
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
        expect(catalog.all()).toEqual(before);
      }));

    it('keeps non-ASCII SQLite identifiers distinct', () =>
      withRealSQLite(undefined, async (driver) => {
        authFnCliTables = [authFnApiKeyTable];
        driver.exec('CREATE TABLE tenant_auth_api_Keys (id TEXT PRIMARY KEY)');
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        const { sql } = await generateDefaultSQLiteMigration();
        expect(sql).toContain('CREATE TABLE IF NOT EXISTS tenant_auth_api_keys (');
        driver.exec('CREATE INDEX idx_authfn_api_keys_user_id_created_at ON tenant_auth_api_Keys (id)');
        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toMatch(/index idx_authfn_api_keys_user_id_created_at.*conflicts with.*on tenant_auth_api_Keys/);
        expect(fs.readdirSync(migrationsDir)).toEqual([]);
      }));

    it('prints executable DDL for the missing configured tracker and generates after it is created', () => {
      const table = sqliteTable('Auth Version History', {
        namespace: sqliteText('Library Name').primaryKey(),
        version: sqliteInteger('Schema Version'),
        appliedAt: sqliteText('Recorded At'),
      });
      return withRealSQLite(table, async (driver, adapter) => {
        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toContain('Auth Version History');
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
        const statement = stderr.match(/^CREATE TABLE .*;$/m)?.[0];
        expect(statement).toBeDefined();
        driver.exec(statement!);
        expect(await adapter.getSchemaVersion(authNamespace)).toBe(0);
        expect(driver.prepare('PRAGMA table_info("Auth Version History")').all()).toEqual([
          expect.objectContaining({ name: 'Library Name', type: 'TEXT', pk: 1 }),
          expect.objectContaining({ name: 'Schema Version', type: 'INTEGER' }),
          expect.objectContaining({ name: 'Recorded At' }),
        ]);
        process.exitCode = undefined;
        expect((await runCli({ mixed: false })).stderr).toBe('');
        expect(fs.readdirSync(migrationsDir)).toEqual([expect.stringMatching(/_tenant_auth_v4\.sql$/)]);
      });
    });

    it('requires an explicit timestamp column name when suggesting recovery DDL', () => {
      const table = sqliteTable(trackerName, {
        namespace: sqliteText('namespace').primaryKey(),
        version: sqliteInteger('version'),
        appliedAt: sqliteText(),
      });
      return withRealSQLite(table, async (driver) => {
        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toContain('pass the SQL name for the Drizzle tracker column appliedAt as the first argument to its column builder');
        expect(stderr).not.toContain('CREATE TABLE');
        expect(process.exitCode).toBe(1);
        driver.exec(createTracker);
        process.exitCode = undefined;
        expect((await runCli({ mixed: false })).stderr).toBe('');
      });
    });

    it.each(['the same run', 'an earlier run'])('refuses a fresh AuthFn index already claimed in %s', (when) =>
      withRealSQLite(sqliteTracker, async (driver, adapter) => {
        driver.exec(createTracker);
        authFnCliTables = createCoreTables();
        const sibling = 'second_auth';
        if (when === 'an earlier run') {
          expect((await runCli({ mixed: false })).stderr).toBe('');
          const [file] = fs.readdirSync(migrationsDir);
          driver.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
          expect(await adapter.getSchemaVersion(authNamespace)).toBe(4);
        }
        const before = driver.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
        const files = fs.existsSync(migrationsDir) ? fs.readdirSync(migrationsDir) : [];
        const { stdout, stderr } = await runCli({ mixed: false, setup: `authfn({ namespace: '${sibling}' });` });
        expect(stderr).toMatch(/index idx_authfn_users_primary_email.*(?:second_auth|tenant_auth)/);
        expect(process.exitCode).toBe(1);
        expect(stdout).not.toMatch(/Generated:|File:/);
        expect(fs.existsSync(migrationsDir) ? fs.readdirSync(migrationsDir) : []).toEqual(files);
        expect(driver.prepare('SELECT * FROM sqlite_schema ORDER BY name').all()).toEqual(before);
        expect(await adapter.getSchemaVersion(sibling)).toBe(0);
      }));

    it.each([
      { name: 'table', mapping: sqliteTable('test_custom_tokens', { id: sqliteText('id') }),
        diagnostic: /oauth_provider_tokens to table test_custom_tokens.*tenant_auth_oauth_provider_tokens/ },
      { name: 'column', mapping: sqliteTable(tokenTable, { id: sqliteText('user_id') }),
        diagnostic: /oauth_provider_tokens\.id to column user_id.*would create id/ },
    ])('refuses a Drizzle $name mapping that differs from the fresh AuthFn table', ({ mapping, diagnostic }) =>
      withRealSQLite(sqliteTracker, async (driver) => {
        driver.exec(createTracker);
        postgresAdapter!.drizzle!.schema = { oauth_provider_tokens: mapping };
        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toMatch(diagnostic);
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
      }));

    it('requires an explicit column name only for a field in the fresh AuthFn schema', () =>
      withRealSQLite(sqliteTracker, async (driver) => {
        driver.exec(createTracker);
        authFnCliTables = authFnTables;
        postgresAdapter!.drizzle!.schema = { users: sqliteTable(`${authNamespace}_users`, {
          id: sqliteText('id'), primaryEmail: sqliteText(),
        }) };
        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toContain('pass the SQL name for the Drizzle column users.primaryEmail as the first argument to its column builder');
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
        authFnCliTables = [tokenSchema];
        process.exitCode = undefined;
        expect((await runCli({ mixed: false })).stderr).toBe('');
      }));

    it('refuses an empty tracker whose Drizzle version column decodes integers as booleans', () => {
      const table = sqliteTable(trackerName, {
        namespace: sqliteText('namespace').primaryKey(),
        version: sqliteInteger('version', { mode: 'boolean' }),
      });
      return withRealSQLite(table, async (driver) => {
        driver.exec(createTracker);
        const { stderr } = await runCli({ mixed: false });
        expect(stderr).toMatch(/tracker version column.*version.*number/);
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
      });
    });

    it('refuses a sibling whose version read fails with the tracker present', async () => {
      const { db, catalog } = sqliteFixture({ version: 0 });
      try {
        db.exec(createTracker);
        plugFnCliTables = [{ modelName: 'test_sibling_item', fields: { id: { type: 'string', required: true } } }];
        const connection = await connect.getMockImplementation()!();
        connection.adapter.getSchemaVersion = vi.fn(async (namespace: string) => {
          if (namespace !== authNamespace) throw new Error('test sibling read denied');
          return 0;
        });
        const before = catalog();
        const { stderr } = await runCli({ mixed: true });
        expect(stderr).toContain('test sibling read denied');
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(migrationsDir)).toBe(false);
        expect(catalog()).toBe(before);
      } finally {
        db.close();
      }
    });

    it.each([
      { message: 'test version tracker read denied', version: 0 },
      { message: 'no such table: unrelated_table', version: 0 },
      { message: `no such table: ${trackerName}`, version: 3 },
    ])('refuses a failed version read ($message) with physical version $version', async ({ message, version }) => {
      const { db, catalog, read } = sqliteFixture({ version });
      try {
        const connection = await connect.getMockImplementation()!();
        connection.adapter.getSchemaVersion = vi.fn().mockRejectedValue(Object.assign(new Error(message), { code: 'SQLITE_ERROR' }));
        const before = catalog();
        const { stdout, stderr } = await runCli({ mixed: false });
        expect(stderr).toContain(message);
        expect(process.exitCode).toBe(1);
        expect(stdout).not.toMatch(/File:|Introspecting/);
        expect(fs.existsSync(migrationsDir)).toBe(false);
        expect(read()).toBe(version);
        expect(catalog()).toBe(before);
      } finally {
        db.close();
      }
    });

    it.each([4, 2])('refuses a fresh v%i install over an existing AuthFn table with no files and no dry-run content', async (targetVersion) => {
      const { db, catalog } = sqliteFixture({ version: 0 });
      authFnTargetVersion = targetVersion;
      try {
        postgresAdapter!.drizzle!.schema = { [tokenTable]: sqliteToken };
        postgresAdapter!.drizzle!.namespace = { enabled: true, name: authNamespace };
        db.exec(`CREATE TABLE ${tokenTable} (id TEXT NOT NULL PRIMARY KEY)`);
        const before = catalog();
        for (const args of [[], ['--dry-run']]) {
          const { stdout, stderr } = await runCli({ mixed: false, args });
          expect(process.exitCode).toBe(1);
          expect(stderr).toContain(`the oauth_provider_tokens table main.${tokenTable} already exists`);
          expect(stdout).not.toMatch(/Generated:|File:|From version|Writing migration|Introspecting/);
          expect(fs.existsSync(migrationsDir)).toBe(false);
          expect(catalog()).toBe(before);
          process.exitCode = undefined;
        }
      } finally {
        db.close();
      }
    });

    it.each([4, 2])('plans the other library when plugin discovery fails for a fresh v%i AuthFn over an existing table', async (targetVersion) => {
      const { db } = sqliteFixture({ version: 0 });
      authFnTargetVersion = targetVersion;
      try {
        db.exec(`CREATE TABLE ${tokenTable} (id TEXT NOT NULL PRIMARY KEY)`);
        const { stdout, stderr } = await runCli({ mixed: true, extraAuthConfig: ['plugins: [passwordPlugin]'], args: ['--dry-run'] });
        expect(stderr).toMatch(/Error processing authfn:\s+Cannot read plugin schema/);
        expect(stderr).not.toContain('already exists');
        expect(process.exitCode).toBeUndefined();
        expect(stdout).toMatch(/File: \d+_plugfn_v2\.sql/);
        expect(stdout).not.toMatch(new RegExp(`File: \\d+_${authNamespace}_v`));
      } finally {
        db.close();
      }
    });

    it.each([
      { scenario: 'an upgrade', adapterSeesTracker: true, diagnostic: /Cannot resolve AuthFn plugin declarations \(passwordPlugin\)/ },
      { scenario: 'a v3 tracker row hidden from the adapter', adapterSeesTracker: false, diagnostic: /records v3, but the adapter reads v0/ },
      { scenario: 'a v1 tracker row hidden from the adapter for a v2 target', version: 1, targetVersion: 2, adapterSeesTracker: false,
        diagnostic: /records v1, but the adapter reads v0/ },
    ])('still refuses $scenario when plugin discovery fails', async ({ version, targetVersion = 4, adapterSeesTracker, diagnostic }) => {
      const { db } = sqliteFixture({ version, adapterSeesTracker });
      authFnTargetVersion = targetVersion;
      try {
        const { stdout, stderr } = await runCli({ mixed: true, extraAuthConfig: ['plugins: [passwordPlugin]'], args: ['--dry-run'] });
        expect(process.exitCode).toBe(1);
        expect(stderr).toMatch(diagnostic);
        expect(stdout).not.toMatch(/File:|From version|Introspecting/);
      } finally {
        db.close();
      }
    });

    it('still plans an upgrade of a target below v4 from its recorded version', async () => {
      const { db } = sqliteFixture({ version: 1 });
      authFnTargetVersion = 2;
      try {
        const { stdout, stderr } = await runCli({ mixed: false, args: ['--dry-run'] });
        expect(stderr).toBe('');
        expect(stdout).toContain('Current version: v1');
        expect(stdout).toContain('File: ');
      } finally {
        db.close();
      }
    });

    it.each([0, 3])('refuses a target below v4 when its version changes from v1 to v%i while planning', async (later) => {
      const { db } = sqliteFixture({ version: 1 });
      authFnTargetVersion = 2;
      try {
        const connection = await connect.getMockImplementation()!();
        connection.adapter.getSchemaVersion = vi.fn(async () => later).mockResolvedValueOnce(1);
        connect.mockResolvedValue(connection);
        const { stdout, stderr } = await runCli({ mixed: false, args: ['--dry-run'] });
        expect(process.exitCode).toBe(1);
        expect(stderr).toContain(`changed from v1 to v${later} while planning`);
        expect(stdout).not.toMatch(/File:|From version/);
      } finally {
        db.close();
      }
    });

    it('refuses a fresh plan when an AuthFn install commits before introspection', async () => {
      const { db, read } = sqliteFixture({ version: 0 });
      try {
        const connection = await connect.getMockImplementation()!();
        const prepare = connection.rawConnection.prepare;
        let installed = false;
        // Commit the install when introspection lists the tables, after the first version read.
        connection.rawConnection.prepare = (sql: string) => {
          if (!installed && /SELECT name as table_name/.test(sql)) {
            installed = true;
            db.exec(`CREATE TABLE ${trackerName} (namespace TEXT PRIMARY KEY, version INTEGER, updated_at TEXT);
              INSERT INTO ${trackerName} (namespace, version) VALUES ('${authNamespace}', 3);
              CREATE TABLE ${tokenTable} (id TEXT NOT NULL PRIMARY KEY);`);
          }
          return prepare(sql);
        };
        connect.mockResolvedValue(connection);
        const { stdout, stderr } = await runCli({ mixed: false, args: ['--dry-run'] });
        expect(process.exitCode).toBe(1);
        expect(stderr).toMatch(/records v3, but the adapter reads v0/);
        expect(stdout).not.toMatch(/File:|From version/);
        expect(read()).toBe(3);
      } finally {
        db.close();
      }
    });

    it.each(['target', 'planner', 'marker'])('passes the SQLite %s regressions on the platform SQLite runtime', async (name) => {
      const suite = fileURLToPath(new URL(`../../test/authfn-v4-sqlite-${name}.test.mjs`, import.meta.url));
      try {
        await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--test', '--test-timeout=10000', suite], { timeout: 30_000 });
      } catch (error) {
        throw new Error((error as Error & { stdout?: string }).stdout || String(error), { cause: error });
      }
    }, 35_000);
  });

  describe('PostgreSQL retirement marker', () => {
    function connectPostgres(rawQuery: (sql: string, params?: unknown[]) => Promise<unknown>, version = getSchemaVersion) {
      authFnCliTables = [tokenSchema];
      useAdapter('drizzle');
      const queryVersion = async (sql: string, params?: unknown[]) => sql.startsWith('SELECT "version" AS version FROM ')
        ? { rows: [{ version: await version(String(params?.[0])) }] }
        : rawQuery(sql, params);
      connect.mockResolvedValue({
        dialect: 'postgres', adapter: { initialize, getSchemaVersion: version },
        rawConnection: { query: version === getSchemaVersion ? queryVersion : rawQuery }, close,
      });
    }

    const unsafeExistingIndex = {
      name: tokenIndex, tablename: tokenTable, columns: ['legacy_id'], is_unique: true,
    };

    async function expectPostgresRefusal(diagnostic: RegExp, {
      dryRun = false, omittedValue, args = [], versions, ...options
    }: Omit<Parameters<typeof runCli>[0], 'mixed'> & {
      dryRun?: boolean;
      omittedValue?: string;
      versions?: { read: () => Promise<unknown>; expected: unknown };
    } = {}) {
      const previous = authVersion;
      const outputFiles = () => fs.existsSync(migrationsDir) ? fs.readdirSync(migrationsDir).sort() : undefined;
      const before = outputFiles();
      const { stdout, stderr } = await runCli({ mixed: true, args: dryRun ? [...args, '--dry-run'] : args, ...options });
      expect(stderr).toMatch(diagnostic);
      if (omittedValue) expect(stderr).not.toContain(omittedValue);
      expect(process.exitCode).toBe(1);
      expect(stdout).not.toMatch(/Generated:|File:|From version|Writing migration/);
      expect(outputFiles()).toEqual(before);
      expect(authVersion).toBe(previous);
      if (versions) expect(await versions.read()).toEqual(versions.expected);
      process.exitCode = undefined;
    }

    function pluginListEscape(scenario: string, setup: string) {
      return {
        scenario, setup, extraAuthConfig: ['plugins'],
        diagnostic: /plugin declarations \(plugins\).*Keep the current schema.*AUTH-68/,
      };
    }

    function placementEscape(scenario: string, use: string) {
      return {
        scenario, setup: `const placement = { indexId: "test-id" }; ${use}`,
        extraAuthConfig: ['credentialPlacement: placement'],
        diagnostic: /credentialPlacement\.indexId is not statically known \(placement\)/,
      };
    }

    const configEscapes = [
      {
        scenario: 'wrapped password, API-key and OAuth provider plugins',
        extraAuthConfig: ['plugins: authFnPlugins(authFnPasswordPlugin(), ...[authFnApiKeyPlugin(), oauth.provider()])'],
        diagnostic: /plugin declarations \(authFnPasswordPlugin, authFnApiKeyPlugin, oauth\.provider\).*Keep the current schema.*AUTH-68/,
      },
      pluginListEscape('a plugin list passed to a helper',
        'const plugins = []; function append(list) { list.push(passwordPlugin()); } append(plugins);'),
      placementEscape('a placement object passed to a helper',
        'function change(value) { value.indexId = process.env.TEST_INDEX_ID; } change(placement);'),
      placementEscape('a placement object passed to a computed call',
        'Object["assign"](placement, { indexId: process.env.TEST_INDEX_ID });'),
      pluginListEscape('an exported plugin list', 'export const plugins = [];'),
      placementEscape('a placement object exported under another name', 'export { placement as sharedPlacement };'),
      {
        scenario: 'placement inherited from a config prototype',
        extraAuthConfig: ['__proto__: { credentialPlacement: { indexId: "test-id" } }'],
        diagnostic: /Cannot verify AuthFn namespace \(__proto__\)/,
      },
      {
        scenario: 'an inherited placement index ID',
        extraAuthConfig: ['credentialPlacement: { __proto__: { indexId: "test-id" } }'],
        diagnostic: /credentialPlacement\.indexId is not statically known \(__proto__\)/,
      },
      {
        scenario: 'schema supplied by a plugin prototype',
        extraAuthConfig: ['plugins: [{ name: "test-plugin", __proto__: { schema: {} } }]'],
        diagnostic: /plugin declarations \(test-plugin\.__proto__\).*AUTH-68/,
      },
      {
        scenario: 'a shadowed config binding',
        setup: 'const migrationConfig = { namespace: "test-outer-namespace" };',
        authCall: `{ const migrationConfig = { namespace: "${authNamespace}", credentialPlacement: { indexId: "test-id" } };
          authfn(migrationConfig); }`,
        diagnostic: /Cannot verify AuthFn namespace \(migrationConfig\)/,
      },
    ];

    const namespaceEscapes = [
      { scenario: 'a reassigned namespace', setup: 'let ns = "tenant_auth"; ns = "test_actual";', authCall: 'authfn({ namespace: ns });', name: 'ns' },
      { scenario: 'a mutated config namespace', setup: 'const config = { namespace: "tenant_auth" }; config.namespace = "test_actual";', authCall: 'authfn(config);', name: 'config' },
      { scenario: 'a config namespace changed through an alias', setup: 'const config = { namespace: "tenant_auth" }; const alias = config; alias.namespace = "test_actual";', authCall: 'authfn(config);', name: 'config' },
      { scenario: 'an environment namespace', authCall: 'authfn({ namespace: process.env.TEST_NAMESPACE });', name: 'process\\.env\\.TEST_NAMESPACE' },
      { scenario: 'an empty namespace', authCall: 'authfn({ namespace: "" });', name: 'empty string' },
      ...['__proto__', '["__proto__"]: __proto__', '"__proto__": __proto__'].map((entry) => ({
        scenario: `a prototype-shaped namespace via ${entry}`,
        setup: 'const __proto__ = { namespace: "test-other" };',
        authCall: `authfn({ ${entry}, plugins: [] });`,
        name: '__proto__',
      })),
    ].map(({ name, ...testCase }) => ({ ...testCase, beforeVersionRead: true,
      diagnostic: new RegExp(`Cannot verify AuthFn namespace \\(${name}\\)`),
    }));

    const unresolvedConfigs = [
      {
        scenario: 'an imported config', setup: 'import { importedConfig } from "./runtime-config.js";',
        authCall: 'authfn(importedConfig);', beforeVersionRead: true,
        diagnostic: /libraries\.ts:3: importedConfig.*Declare the config inline or with local constants/,
      },
      {
        scenario: 'a config factory', authCall: 'authfn(makeConfig(passwordPlugin()));', dryRun: true, beforeVersionRead: true,
        diagnostic: /libraries\.ts:3: makeConfig.*Declare the config inline or with local constants/,
      },
      {
        scenario: 'a config factory with a literal value',
        authCall: 'authfn(makeConfig({ clientSecret: "test-config-value" }));',
        omittedValue: 'test-config-value', beforeVersionRead: true,
        diagnostic: /libraries\.ts:3: .*makeConfig/,
      },
    ];

    const invalidConfigs = [...configEscapes.map((fixture) => ({ ...fixture, beforeVersionRead: false })),
      ...namespaceEscapes, ...unresolvedConfigs];
    it.each(invalidConfigs)('refuses $scenario before emitting a migration', async ({ diagnostic, beforeVersionRead, ...options }) => {
      const raw = vi.fn(postgresMarkerFixture());
      connectPostgres(raw);
      await expectPostgresRefusal(diagnostic, options);
      if (beforeVersionRead) {
        expect(getSchemaVersion).not.toHaveBeenCalled();
        expect(raw).not.toHaveBeenCalled();
      }
      expect(authVersion).toBe(3);
    });

    it('includes an unresolved AuthFn declaration during auto-discovery', async () => {
      const authPath = path.join(testDir, 'auth.ts');
      fs.writeFileSync(authPath, 'authfn(runtimeConfig);');
      fs.writeFileSync(configPath, JSON.stringify({
        adapter: { type: 'drizzle' }, autoDiscover: { patterns: [authPath, librariesPath] }, migrationsDir,
      }));
      connectPostgres(postgresMarkerFixture());
      await expectPostgresRefusal(/auth\.ts:1: runtimeConfig/, { authCall: '' });
    });

    it('keeps the unresolved-config warning on PostgreSQL with AuthFn v3', async () => {
      connectPostgres(postgresMarkerFixture());
      authFnTargetVersion = 3;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { stdout, stderr } = await runCli({ mixed: true, authCall: unresolvedConfigs[1].authCall, args: ['--dry-run'] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not extract config from authfn call'));
      expect(stderr).toBe('');
      expect(stdout).toMatch(/File: \d+_plugfn_v2\.sql/);
    });

    it.each([
      { scenario: 'a restrictive marker', options: { marker: { is_nullable: 'NO' } }, diagnostic: /placement_retired_index_id.*nullable, writable string/ },
      {
        scenario: 'a replacement blocked by an incoming FK',
        options: { indexes: [unsafeExistingIndex], objects: [incomingForeignKey] },
        diagnostic: /test_token_lookup.*foreign key test_token_parent_fk/,
      },
    ])('refuses $scenario before emitting any selected migration', async ({ options, diagnostic }) => {
      connectPostgres(postgresMarkerFixture(options));
      await expectPostgresRefusal(diagnostic, { dryRun: true });
    });

    it.each([
      {
        extraAuthConfig: ['["plugins"]: [passwordPlugin(), apiKeyPlugin, oauth.provider()]'],
        diagnostic: /passwordPlugin, apiKeyPlugin, oauth\.provider.*Keep the current schema.*AUTH-68/,
      },
      pluginListEscape('a mutated plugin list',
        'const plugins = [{ name: "test-inline" }]; plugins.push(passwordPlugin());'),
    ])('names unresolved plugin declarations before introspecting', async ({ diagnostic, ...options }) => {
      const raw = vi.fn(postgresMarkerFixture());
      connectPostgres(raw);
      await expectPostgresRefusal(diagnostic, options);
      expect(getSchemaVersion).toHaveBeenCalledWith(authNamespace);
      expect(raw).not.toHaveBeenCalled();
    });

    it.each([
      { current: 2, target: 3, plugins: '[passwordPlugin()]' },
      { current: 4, target: 4, plugins: '[oauth.provider()]' },
      { current: 3, target: 4, plugins: '[{ name: "test-inline", routes: () => [] }]' },
      { current: 3, target: 4, plugins: 'safePlugins', setup: 'const safePlugins = [{ name: "test-inline" }];' },
      {
        current: 3,
        target: 4,
        plugins: 'safePlugins',
        setup: `const plugin = { name: "test-inline" };
          const defaults = [plugin];
          const safePlugins = [...defaults];
          const indexId = "test-id";
          const placement = { indexId };`,
        extraAuthConfig: ['credentialPlacement: { ...placement }'],
      },
    ])('allows plugins $plugins at v$current with target v$target', async ({
      current, target, plugins, setup, extraAuthConfig = [],
    }) => {
      connectPostgres(postgresMarkerFixture());
      authVersion = current;
      authFnTargetVersion = target;
      plugFnCliTables = [siblingSchema];
      const result = await runCli({ mixed: true, args: ['--dry-run'], extraAuthConfig: [`plugins: ${plugins}`, ...extraAuthConfig], setup });
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('-- Migration for plugfn');
      if (target > current) expect(result.stdout).toContain(`From version ${current} to ${target}`);
    });

    it.each([
      { scenario: 'an overlong ID', indexId: 'é'.repeat(256), diagnostic: /credentialPlacement\.indexId exceeds.*255 characters/ },
      { scenario: 'a NUL in the ID', indexId: 'test\0index', diagnostic: /credentialPlacement\.indexId.*without U\+0000/ },
      { scenario: 'an unpaired surrogate in the ID', indexId: 'test\uD800index', diagnostic: /credentialPlacement\.indexId.*UTF-8/ },
      {
        scenario: 'an unresolved ID',
        extraAuthConfig: ['credentialPlacement: { indexId: process.env.TEST_INDEX_ID }'],
        diagnostic: /credentialPlacement\.indexId.*statically known/,
      },
      placementEscape('an ID assigned through a property alias',
        'const alias = placement; alias["indexId"] = process.env.TEST_INDEX_ID;'),
      placementEscape('an ID changed with Object.assign',
        'Object.assign(placement, { indexId: process.env.TEST_INDEX_ID });'),
    ])('refuses $scenario before emitting a migration', async ({ diagnostic, scenario: _scenario, ...options }) => {
      connectPostgres(postgresMarkerFixture({ marker: { data_type: 'character varying', character_maximum_length: 255 } }));
      await expectPostgresRefusal(diagnostic, options);
    });

    const plugTable = 'plugfn_test_plug_table';
    const siblingSchema: TableSchema = { modelName: plugTable, fields: { id: { type: 'string', required: true } } };
    const siblingWithIndex = (name: string, modelName = plugTable): TableSchema => ({
      ...siblingSchema, modelName, indexes: [{ name, fields: ['id'] }],
    });
    const duplicateMarkerTable = { ...tokenSchema, modelName: 'auth_oauth_provider_tokens', indexes: [] };
    const duplicateMarkerClaim =
      /column .*tenant_auth_oauth_provider_tokens\.placement_retired_index_id in the tenant_auth migration plan.*also claimed by column .*placement_retired_index_id in the tenant migration plan/;
    const siblingIndex = 'test_sibling_lookup';
    const newPlugTable = `${plugTable}_created`;
    const reservedColumns: TableSchema['fields'] = { order: { type: 'number' }, user: { type: 'string' } };
    const reservedNameTables: TableSchema[] = [
      {
        ...siblingSchema,
        fields: { ...siblingSchema.fields, ...reservedColumns },
        indexes: [{ name: 'test_plug_order_idx', fields: ['order'] }],
      },
      {
        modelName: newPlugTable,
        fields: { id: { type: 'number', fieldName: 'order' }, user: reservedColumns.user },
        indexes: [{ name: 'test_new_plug_order_idx', fields: ['id'] }],
      },
    ];

    it('allows a filtered PostgreSQL generation without a configured tracker', async () => {
      connectPostgres(postgresMarkerFixture());
      delete postgresAdapter!.drizzle!.schemaVersionsTable;
      plugFnCliTables = [siblingSchema];
      const { stdout, stderr } = await runCli({ mixed: true, args: ['plugfn', '--dry-run'] });
      expect(stderr).toBe('');
      expect(stdout).toContain(`CREATE TABLE IF NOT EXISTS ${plugTable}`);
    });

    it.each([false, true])('finds conflicting public index claims with AuthFn first = %s', async (authFirst) => {
      plugFnCliTables = [siblingWithIndex(tokenIndex)];
      connectPostgres(postgresMarkerFixture({
        relation: { schema: 'public', creation_schema: 'test_role' },
        siblings: [{ name: plugTable, schema: 'public' }],
      }));
      await expectPostgresRefusal(authFirst
        ? /index public\.test_token_lookup.*plugfn migration plan.*also claimed by index public\.test_token_lookup.*tenant_auth migration plan/
        : /index public\.test_token_lookup.*tenant_auth migration plan.*also claimed by index public\.test_token_lookup.*plugfn migration plan/,
      { authFirst });
    });

    it('refuses a catalog collision for a sibling index', async () => {
      plugFnCliTables = [siblingWithIndex(siblingIndex)];
      connectPostgres(postgresMarkerFixture({
        objects: [{ kind: 'sequence', name: siblingIndex }],
      }));
      await expectPostgresRefusal(/test_sibling_lookup.*plugfn migration plan.*occupied by sequence test_sibling_lookup/,
        { authFirst: true, dryRun: true });
    });

    it.each([true, false])('refuses a sibling table outside the token schema with existing token = %s', async (exists) => {
      plugFnCliTables = [siblingSchema];
      connectPostgres(postgresMarkerFixture({ relation: exists ? {} : { oid: null, schema: null }, siblings: [{ name: plugTable, schema: 'public' }] }));
      await expectPostgresRefusal(/Tenant\.OAuth.*public\.plugfn_test_plug_table.*search_path/);
    });

    it('names both namespaces that add the same column to one PostgreSQL table', async () => {
      plugFnCliTables = [duplicateMarkerTable];
      connectPostgres(postgresMarkerFixture());
      await expectPostgresRefusal(duplicateMarkerClaim, { plugNamespace: 'tenant' });
    });

    function useAdapter(adapterType: AdapterConfig['type'], schemaVersionsTable = trackerName) {
      const fields = ['namespace', 'version', 'appliedAt'].map((name) => ({ name }));
      postgresAdapter = {
        type: adapterType,
        drizzle: { dialect: 'postgres', schemaVersionsTable: pgTable(schemaVersionsTable, { namespace: text(), version: integer() }) },
        kysely: { dialect: 'postgres', schemaVersionsTable },
        prisma: { schemaVersionsTable: 'tracker', modelMap: { oauth_provider_tokens: 'token' }, prisma: {
          tracker: {}, token: {},
          _runtimeDataModel: { models: {
            Tracker: { schema: 'test_tracking', dbName: schemaVersionsTable, fields },
            Token: { schema: 'Tenant.OAuth', dbName: tokenTable, fields: [] },
          } },
        } },
      };
    }

    function prismaDatasource(schema?: string) {
      const url = new URL('postgresql://localhost/test-db');
      if (schema !== undefined) url.searchParams.set('schema', schema);
      return { db: { url: { value: url.href } } };
    }

    function useSingleSchemaPrisma(engineConfig?: object) {
      useAdapter('prisma');
      const client = postgresAdapter!.prisma!.prisma;
      for (const model of Object.values<{ schema?: string }>(client._runtimeDataModel.models)) delete model.schema;
      const inlineSchema = '// Application schemas\ndatasource db {\n  provider = "postgresql"\n}\nmodel Token {\n  id Int @id\n  schemas String\n}';
      client._engineConfig = { inlineSchema, ...engineConfig };
    }

    const lineBreakName = (separator: string) => `test_note${separator}DROP TABLE test_child; --`;
    const lineBreakCases = (['drizzle', 'prisma', 'kysely'] as const).flatMap((adapterType) =>
      [['LF', '\n', '\\n'], ['CR', '\r', '\\r'], ['U+2028', ' ', '\\u2028']].flatMap(([label, separator, escaped]) =>
        (['extra', 'changed'] as const).map((shape) => ({ adapterType, label, separator, escaped, shape }))));

    it.each(lineBreakCases)('refuses an $shape token-table column with $label for $adapterType', async ({
      adapterType, separator, escaped, shape,
    }) => {
      const name = lineBreakName(separator);
      connectPostgres(postgresMarkerFixture({ columns: [name] }));
      if (shape === 'changed') {
        authFnCliTables = [{ ...tokenSchema, fields: { ...tokenSchema.fields, note: { type: 'string', required: true, fieldName: name } } }];
      }
      useAdapter(adapterType);
      const display = `column "${tokenTable}.${lineBreakName(escaped)}" in the ${authNamespace} migration plan contains a line break`;
      await expectPostgresRefusal(new RegExp(display.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    });

    const markerIndexClaim =
      `test_sibling_token_idx for table .*${tokenTable} in the tenant migration plan: index would depend on the AuthFn retirement marker`;
    const markerSiblingTable = (fields: string[]) => ({
      ...siblingSchema,
      modelName: 'auth_oauth_provider_tokens',
      fields: { ...siblingSchema.fields, [markerColumn]: { type: 'string' } },
      indexes: [{ name: 'test_sibling_token_idx', fields, unique: true }],
    } as TableSchema);

    it.each([[false, 3], [true, 3], [false, 4]] as const)('refuses a sibling marker index with AuthFn first = %s and version %s', async (authFirst, version) => {
      authVersion = version;
      plugFnCliTables = [markerSiblingTable(['id', markerColumn])];
      connectPostgres(postgresMarkerFixture({ marker: {} }));
      if (version >= 4) postgresAdapter!.drizzle!.schema = {
        oauth_provider_tokens: pgSchema('Tenant.OAuth').table(tokenTable, {}),
      };
      await expectPostgresRefusal(new RegExp(`Tenant\\.OAuth\\.${markerIndexClaim}`), { authFirst, plugNamespace: 'tenant' });

      plugFnCliTables = [markerSiblingTable(['id'])];
      const { stdout, stderr } = await runCli({ mixed: true, authFirst, args: ['--dry-run'], plugNamespace: 'tenant' });
      expect(stderr).toBe('');
      expect(stdout).toContain(`CREATE UNIQUE INDEX "test_sibling_token_idx" ON "Tenant.OAuth"."${tokenTable}" ("id")`);
    });

    const ambiguousModels = [{ ...siblingSchema, modelName: '_tenant_oauth_provider_tokens' }, tokenSchema];
    const ambiguousDiagnostic = /PostgreSQL table _tenant_oauth_provider_tokens: models _tenant_oauth_provider_tokens and oauth_provider_tokens/;
    const ambiguousConfig = { authCall: 'authfn({ namespace: "__tenant" });' };

    it.each(['drizzle', 'prisma', 'kysely'] as const)('qualifies table, column type, index and tracker DDL for %s', async (adapterType) => {
      plugFnCliTables = reservedNameTables;
      const raw = postgresMarkerFixture({
        indexes: [unsafeExistingIndex],
        objects: [{ ...incomingForeignKey, constraint_name: null }],
        siblings: [{ name: plugTable, schema: 'Tenant.OAuth' }],
      });
      connectPostgres(raw);
      const customTracker = adapterType === 'kysely' ? 'test_tracking.custom_versions' : trackerName;
      const qualifiedTracker = `"test_tracking"."${customTracker.split('.').at(-1)}"`;
      useAdapter(adapterType, customTracker);
      authFnCliTables = ambiguousModels;
      await expectPostgresRefusal(ambiguousDiagnostic, ambiguousConfig);
      authFnCliTables = [tokenSchema];
      if (adapterType === 'drizzle') {
        const drizzle = postgresAdapter!.drizzle!;
        drizzle.schema = { oauth_provider_tokens: pgSchema('test_application').table(tokenTable, {}) };
        await expectPostgresRefusal(/Drizzle maps to test_application\..*search_path targets Tenant\.OAuth\./);
        drizzle.schema.oauth_provider_tokens = pgSchema('Tenant.OAuth').table(tokenTable, {});
      }

      const { stdout, stderr } = await runCli({
        mixed: true, args: ['--dry-run'], setup: 'const ns = "tenant_auth";',
        authCall: 'authfn({ namespace: ns });',
      });
      expect(stderr).toBe('');
      expect(stdout).toContain(`ALTER TABLE "Tenant.OAuth"."${tokenTable}" ADD COLUMN "${markerColumn}" pg_catalog.text`);
      expect(stdout).toContain(`DROP INDEX "Tenant.OAuth"."${tokenIndex}"`);
      expect(stdout).toContain(`CREATE INDEX "${tokenIndex}" ON "Tenant.OAuth"."${tokenTable}" ("grant_id")`);
      expect(stdout).toContain(`ALTER TABLE "Tenant.OAuth"."${plugTable}" ADD COLUMN "order" INTEGER`);
      expect(stdout).toContain(`ALTER TABLE "Tenant.OAuth"."${plugTable}" ADD COLUMN "user" pg_catalog.text`);
      expect(stdout).toContain(`CREATE INDEX "test_plug_order_idx" ON "Tenant.OAuth"."${plugTable}" ("order")`);
      expect(stdout).toContain(`CREATE TABLE "Tenant.OAuth"."${newPlugTable}" (\n  "order" INTEGER,\n  "user" pg_catalog.text,\n  CONSTRAINT "${newPlugTable}_pkey" PRIMARY KEY ("order")`);
      expect(stdout).toContain(`CREATE INDEX "test_new_plug_order_idx" ON "Tenant.OAuth"."${newPlugTable}" ("order")`);
      const authMigration = stdout.slice(stdout.search(new RegExp(`^File: \\d+_${authNamespace}_v4`, 'm')));
      const createIndex = authMigration.indexOf(`CREATE INDEX "${tokenIndex}"`);
      expect(createIndex).toBeGreaterThanOrEqual(0);
      expect(createIndex).toBeLessThan(authMigration.indexOf('Update schema version'));
      expect(authMigration).toContain(`UPDATE ${qualifiedTracker} SET "version" = 4`);
      expect(authMigration).toContain(`INSERT INTO ${qualifiedTracker}`);
      expect(authMigration).not.toContain(`UPDATE ${trackerName}`);
      if (adapterType === 'kysely') {
        const down = stdout.slice(stdout.indexOf('export async function down'));
        expect(down).toContain(`ALTER TABLE "Tenant.OAuth"."${plugTable}" DROP COLUMN "order"`);
        expect(down).toContain(`DROP TABLE "Tenant.OAuth"."${newPlugTable}"`);
        expect(down).toContain(`CREATE UNIQUE INDEX "${tokenIndex}" ON "Tenant.OAuth"."${tokenTable}" ("legacy_id")`);
        expect(down).toContain(`UPDATE ${qualifiedTracker} SET "version" = 3`);
      }
      expect(fs.existsSync(migrationsDir)).toBe(false);

      connectPostgres(postgresMarkerFixture({ relation: { oid: null, schema: null } }));
      const fresh = await runCli({ mixed: false, args: ['--dry-run'] });
      expect(fresh.stderr).toBe('');
      expect(fresh.stdout).toContain(`"${markerColumn}" pg_catalog.text`);
    });

    it.each([
      { version: 3, schema: 'test_tracking', engine: { inlineDatasources: prismaDatasource('test_tracking') } },
      { version: 0, schema: 'public', engine: { inlineDatasources: prismaDatasource() } },
      {
        version: 0, schema: 'Separate Tracking', engine: {
          inlineDatasources: prismaDatasource('wrong_schema'),
          overrideDatasources: { db: { url: prismaDatasource('Separate Tracking').db.url.value } },
        },
      },
      {
        version: 3, schema: 'driver_tracking', engine: {
          adapter: { adapterName: '@prisma/adapter-pg', options: { schema: 'driver_tracking' } },
        },
      },
    ])('qualifies a Prisma tracker in $schema from v$version without a model schema', async ({ version, schema, engine }) => {
      authVersion = version;
      const relation = { creation_schema: schema, schema, ...(version === 0 ? { oid: null, schema: null } : {}) };
      connectPostgres(postgresMarkerFixture({ relation }));
      useSingleSchemaPrisma(engine);
      const { stdout, stderr } = await runCli({ mixed: false, args: ['--dry-run'] });
      expect(stderr).toBe('');
      expect(stdout).toContain(`-- From version ${version} to 4`);
      expect(stdout).toContain(`UPDATE "${schema}"."${trackerName}" SET "version" = 4`);
      expect(stdout).toContain(`INSERT INTO "${schema}"."${trackerName}"`);
    });

    it.each([
      { scenario: 'missing datasource metadata' },
      { scenario: 'missing driver options', engine: { adapter: { adapterName: '@prisma/adapter-pg' } } },
    ])('names the Prisma tracker with $scenario', async ({ engine }) => {
      connectPostgres(postgresMarkerFixture());
      useSingleSchemaPrisma(engine);
      postgresAdapter!.prisma!.prisma._runtimeDataModel.models.Token.schema = 'Tenant.OAuth';
      await expectPostgresRefusal(/Cannot verify PostgreSQL schema version tracker tracker .* for prisma/);
      expect(authVersion).toBe(3);
    });

    it('refuses a multiline namespace in a version-only PostgreSQL plan', async () => {
      connectPostgres(postgresMarkerFixture({
        relation: { oid: null, schema: null }, siblings: [{ name: plugTable, schema: 'Tenant.OAuth' }],
      }));
      authFnCliTables = [];
      plugFnCliTables = [siblingSchema];
      await expectPostgresRefusal(/namespace "test\\nnamespace" contains a line break/,
        { authCall: 'authfn({ namespace: "test\\nnamespace" });', dryRun: true });
    });

    it.each(['public', 'Tenant.OAuth'])('refuses an unsafe sibling plan in %s when the token table is absent', async (schema) => {
      const partitioned = schema === 'Tenant.OAuth';
      connectPostgres(postgresMarkerFixture({
        relation: { oid: null, schema: null },
        siblings: [{ name: plugTable, schema }],
        objects: [partitioned ? { kind: 'partitioned table', name: plugTable, schema } : { kind: 'sequence', name: siblingIndex, schema }],
      }));
      authFnCliTables = [authFnApiKeyTable];
      plugFnCliTables = [siblingWithIndex(siblingIndex)];
      await expectPostgresRefusal(partitioned ? /test_sibling_lookup.*cannot verify generated indexes for partitioned table/
        : /test_sibling_lookup.*plugfn migration plan.*occupied by sequence test_sibling_lookup/, { dryRun: true });
    });

    it('names the unproven Drizzle registry key even when the conventional token table is absent', async () => {
      connectPostgres(postgresMarkerFixture({ relation: { oid: null, schema: null } }));
      authFnCliTables = [authFnApiKeyTable];
      const key = `test__${authNamespace}__oauth_provider_tokens`;
      postgresAdapter!.drizzle!.schema = { [key]: pgSchema('test_application').table(tokenTable, {}) };
      await expectPostgresRefusal(new RegExp(`Drizzle mapping for ${authNamespace}.*candidate keys: ${key}`), { dryRun: true });
    });

    it.each([3, 4])('checks a legacy token table omitted from the AuthFn v%s models', async (version) => {
      connectPostgres(postgresMarkerFixture());
      authVersion = version;
      authFnCliTables = [];
      if (version === 4) {
        plugFnCliTables = [siblingWithIndex(siblingIndex)];
        postgresAdapter!.drizzle!.schema = {
          oauth_provider_tokens: pgSchema('test_other_app').table(tokenTable, {}),
          [plugTable]: pgSchema('Tenant.OAuth').table(plugTable, {}),
        };
      }
      await expectPostgresRefusal(version === 3 ? /placement_retired_index_id.*migration would not add a compatible nullable string/
        : /AuthFn token table: Drizzle maps to test_other_app.*search_path targets Tenant\.OAuth/);
    });

    it.each([true, false])('verifies active Drizzle token keys with a table alias = %s', async (tableAlias) => {
      connectPostgres(postgresMarkerFixture());
      postgresAdapter!.drizzle!.schema = {
        oauth_provider_tokens: pgSchema('Tenant.OAuth').table(tokenTable, {}),
        [tokenTable]: pgSchema('test_other_app').table(tokenTable, {}),
      };
      const { stdout, stderr } = await runCli({ mixed: false, args: ['--dry-run'] });
      expect(stderr).toBe('');
      expect(stdout).toContain(`ALTER TABLE "Tenant.OAuth"."${tokenTable}" ADD COLUMN "${markerColumn}" pg_catalog.text`);
      postgresAdapter!.drizzle!.schema.default_oauth_provider_tokens = tableAlias ? pgTable(tokenTable, {}) : {};
      await expectPostgresRefusal(tableAlias ? /oauth_provider_tokens maps to Tenant\.OAuth.*default_oauth_provider_tokens maps to search_path/
        : /unsupported definition at default_oauth_provider_tokens.*Expected a table at Tenant\.OAuth/);
    });

    it.each([plugTable, `default_${plugTable}`])('refuses a conflicting Drizzle sibling mapping at %s', async (key) => {
      connectPostgres(postgresMarkerFixture({ relation: { oid: null, schema: null } }));
      authFnCliTables = [];
      plugFnCliTables = [siblingWithIndex(siblingIndex)];
      postgresAdapter!.drizzle!.schema = { [key]: pgSchema('test_other_app').table(plugTable, {}) };
      await expectPostgresRefusal(key === plugTable
        ? /table for plugfn.*Drizzle maps to test_other_app.*search_path targets Tenant\.OAuth/
        : /Drizzle mapping for plugfn.*candidate keys: default_plugfn_test_plug_table \(test_other_app\.plugfn_test_plug_table\)/);
    });

    async function withPostgresFixture(run: (fixture: {
      client: import('pg').Client;
      schema: string;
      schemaName: string;
      sibling: string;
      version: ReturnType<typeof vi.fn<(namespace: string) => Promise<number>>>;
      versions: () => Promise<unknown[]>;
      readVersion: (relation: string) => (namespace: string) => Promise<number>;
    }) => Promise<void>, transactional = true) {
      const { Client } = await import('pg');
      const client = new Client({ connectionString: process.env.AUTHFN_TEST_POSTGRES_URL, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
      await client.connect();
      const schemaName = `AuthFn Fixture ${process.pid}`;
      const schema = `"${schemaName}"`;
      const sibling = `"AuthFn Sibling ${process.pid}"`;
      const readVersion = (relation: string) => async (namespace: string) => (await client.query(
        `SELECT version FROM ${relation} WHERE namespace = $1`, [namespace],
      )).rows[0]?.version ?? 0;
      const version = vi.fn(readVersion(`${schema}.${trackerName}`));
      const versions = () => Promise.all([authNamespace, 'plugfn'].map((name) => version(name)));
      let installed = false;
      try {
        await client.query(`${transactional ? 'BEGIN;' : ''}
          CREATE SCHEMA ${schema}; CREATE SCHEMA ${sibling};
          SET ${transactional ? 'LOCAL ' : ''}search_path TO ${schema}, ${sibling};
          CREATE TYPE tracker_key AS ENUM ('${authNamespace}', '__tenant', 'tenant', 'plugfn');
          CREATE TABLE ${trackerName} (namespace tracker_key PRIMARY KEY, version integer, updated_at timestamptz);
          INSERT INTO ${trackerName} VALUES ('${authNamespace}', 3, now()), ('__tenant', 3, now()), ('plugfn', 1, now());
          CREATE TABLE ${sibling}.${trackerName} (LIKE ${trackerName} INCLUDING ALL);
          INSERT INTO ${sibling}.${trackerName} SELECT * FROM ${trackerName};
        `);
        installed = true;
        connectPostgres((sql, params) => client.query(sql, params), version);
        postgresAdapter!.drizzle!.schemaVersionsTable = pgSchema(schemaName).table(trackerName, { namespace: text(), version: integer() });
        await run({ client, schema, schemaName, sibling, version, versions, readVersion });
      } finally {
        try {
          if (transactional) await client.query('ROLLBACK');
          else if (installed) await client.query(`DROP SCHEMA ${schema}, ${sibling} CASCADE`);
        } finally {
          await client.end();
        }
      }
    }

    async function withKyselyMigrator(client: import('pg').Client, schema: string, run: (migrator: Migrator) => Promise<void>,
      disableTransactions = true, plugins: KyselyPlugin[] = [],
    ) {
      const db = new Kysely({ dialect: new PostgresDialect({ pool: {
        connect: async () => Object.assign(client, { release() {} }), end: async () => {},
      } }), plugins });
      const dependencies = path.resolve(path.dirname(createRequire(import.meta.url).resolve('kysely')), '../../..');
      fs.symlinkSync(dependencies, path.join(testDir, 'node_modules'), 'dir');
      const provider = new FileMigrationProvider({ fs: fs.promises, path, migrationFolder: migrationsDir });
      try {
        const files = fs.readdirSync(migrationsDir).filter((file) => file.endsWith('.ts')).sort();
        expect(Object.keys(await provider.getMigrations()).sort()).toEqual(files.map((file) => path.parse(file).name));
        await run(new Migrator({ db, provider, migrationTableSchema: schema, disableTransactions }));
      } finally {
        await db.destroy();
      }
    }

    async function generateMixedFiles(authFirst = false) {
      expect((await runCli({ mixed: true, authFirst })).stderr).toBe('');
      return fs.readdirSync(migrationsDir);
    }

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL)('resumes with a current nonmember mapped to another schema', () =>
      withPostgresFixture(async ({ client, schema, sibling, version }) => {
        authFnCliTables = [{ ...authFnApiKeyTable, indexes: [] }];
        plugFnCliTables = [siblingSchema];
        postgresAdapter!.drizzle!.schema = { [plugTable]: pgSchema(sibling.slice(1, -1)).table(plugTable, {}) };
        await client.query(`SET LOCAL search_path TO ${schema}; CREATE TABLE ${schema}.tenant_api_keys (id text PRIMARY KEY);
          INSERT INTO ${schema}.${trackerName} VALUES ('tenant', 3, now());
          UPDATE ${schema}.${trackerName} SET version = 2 WHERE namespace = 'plugfn';
          CREATE TABLE ${sibling}.${plugTable} (id text PRIMARY KEY)`);
        const options = { mixed: false, setup: 'plugFn({}); authfn({ namespace: "tenant" });' };
        expect((await runCli(options)).stderr).toBe('');
        const file = fs.readdirSync(migrationsDir).find((name) => name.includes(`_${authNamespace}_v4`))!;
        await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
        const resumed = await runCli({ ...options, args: ['--dry-run'] });
        expect(resumed.stderr).toBe('');
        expect(resumed.stdout).toMatch(/File: \d+_tenant_v4\.sql/);
        expect([await version('tenant'), await version('plugfn')]).toEqual([3, 2]);
      }), 60_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL).each([true, false])(
      'applies a batch without a token table to its resolved targets with existing sibling = %s', (existingSibling) => withPostgresFixture(async ({
        client, schema, schemaName, sibling, version, versions, readVersion,
      }) => {
        const apiKeys = `${authNamespace}_api_keys`;
        const authAnchor = `${authNamespace}_test_anchor`;
        const authFirst = existingSibling;
        const planningPath = `SET LOCAL search_path TO public, ${schema}, pg_catalog`;
        const reversedPath = `SET LOCAL search_path TO ${sibling}, ${schema}, pg_catalog`;
        const refuseWithVersions = (diagnostic: RegExp, expected: unknown = [3, 1], options?: Parameters<typeof expectPostgresRefusal>[1]) =>
          expectPostgresRefusal(diagnostic, { ...options, versions: { read: versions, expected } });
        const records = async () => (await client.query(`
          SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND left(c.relname, 26) = '_superfunctions_migration_'
        `, [schemaName])).rows.map(({ name }) => name);
        await client.query(`
          CREATE TABLE ${plugTable} (id text PRIMARY KEY, legacy_id text);
          ${existingSibling ? `CREATE INDEX ${siblingIndex} ON ${plugTable} (legacy_id);` : ''}
          CREATE TABLE ${authAnchor} (id text PRIMARY KEY);
          CREATE TABLE ${sibling}.${authAnchor} (LIKE ${authAnchor});
          CREATE TABLE ${sibling}.${plugTable} (LIKE ${plugTable});
          CREATE INDEX ${siblingIndex} ON ${sibling}.${plugTable} (legacy_id);
          CREATE SEQUENCE ${sibling}.idx_authfn_api_keys_user_id_created_at;
          CREATE SEQUENCE ${sibling}.${apiKeys}_pkey;
          CREATE SEQUENCE idx_authfn_api_keys_user_id_created_at;
          CREATE DOMAIN ${sibling}.text AS pg_catalog.text CHECK (VALUE <> '${plugTable}');
        `);
        authFnCliTables = [
          { ...authFnApiKeyTable, fields: { ...authFnApiKeyTable.fields, userId: { ...authFnApiKeyTable.fields.userId, unique: true } } },
          { modelName: authAnchor, fields: { ...siblingSchema.fields, test_alias: { type: 'string', unique: true } } },
        ];
        plugFnCliTables = [siblingWithIndex(siblingIndex, existingSibling ? plugTable : newPlugTable)];
        for (const searchPath of [`SET LOCAL search_path TO ${schema}, ${sibling}, pg_catalog`, reversedPath]) {
          await client.query(searchPath);
          await refuseWithVersions(/Cannot verify the PostgreSQL application schema.*AuthFn Fixture.*AuthFn Sibling.*match/);
        }
        await client.query(planningPath);
        const drizzleConfig = postgresAdapter!;
        useAdapter('kysely');
        await expectPostgresRefusal(/Cannot verify PostgreSQL schema version tracker/);
        postgresAdapter = drizzleConfig;
        postgresAdapter!.drizzle!.schema = { [authAnchor]: pgSchema(schemaName).table(authAnchor, {}) };
        await expectPostgresRefusal(/idx_authfn_api_keys_user_id_created_at.*occupied by sequence/, { dryRun: true });
        expect(await version(authNamespace)).toBe(3);
        await client.query('DROP SEQUENCE idx_authfn_api_keys_user_id_created_at');
        if (existingSibling) {
          const tracker = `${schema}.${trackerName}`;
          await client.query(`SAVEPOINT tracker_storage; CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;
            ALTER TABLE ${tracker} ALTER COLUMN namespace TYPE public.citext USING namespace::pg_catalog.text::public.citext`);
          plugFnTargetVersion = 4;
          plugFnCliTables = [siblingSchema];
          const alias = authNamespace.toUpperCase();
          expect(await version(alias)).toBe(3);
          await refuseWithVersions(new RegExp(`tracker rows for .*(${authNamespace}.*${alias}|${alias}.*${authNamespace}).*${trackerName}\\.namespace`), [3, 1], { plugNamespace: alias });
          plugFnCliTables = [siblingWithIndex(siblingIndex)];
          await client.query(`ROLLBACK TO tracker_storage; ALTER TABLE ${tracker} ALTER COLUMN version TYPE numeric(2,1);
            UPDATE ${tracker} SET version = 9 WHERE namespace = 'plugfn'`);
          plugFnTargetVersion = 10;
          await refuseWithVersions(/tracker version column .*\.version \(numeric\(2,1\)\) cannot store version 10 exactly/, ['3.0', '9.0']);
          await client.query(`ROLLBACK TO tracker_storage; ALTER TABLE ${tracker} RENAME COLUMN version TO legacy_version;
            ALTER TABLE ${tracker} ADD COLUMN version integer GENERATED ALWAYS AS (legacy_version) STORED`);
          await refuseWithVersions(/tracker version column .*\.version: expected writable/);
          await client.query('ROLLBACK TO tracker_storage; RELEASE tracker_storage');
          plugFnTargetVersion = 2;
        }
        for (const claim of [`${apiKeys}_pkey`, `${apiKeys}_user_id_key`, `${authAnchor}_test_alias_key`]) {
          plugFnCliTables = [siblingWithIndex(claim)];
          await refuseWithVersions(new RegExp(`${claim}.*also claimed by`), [3, 1], { authFirst, dryRun: authFirst });
        }
        plugFnCliTables = [siblingWithIndex(siblingIndex, existingSibling ? plugTable : newPlugTable)];
        const files = await generateMixedFiles(authFirst);
        expect(files).toHaveLength(2);
        const authSql = fs.readFileSync(path.join(migrationsDir, files.find((file) => file.includes(`_${authNamespace}_v4`))!), 'utf8');

        await client.query(`${reversedPath};
          SAVEPOINT before_apply; CREATE TABLE ${schema}.${apiKeys} (id text)`);
        await expect(client.query(authSql)).rejects.toMatchObject({ code: '42P07' });
        await client.query('ROLLBACK TO before_apply');
        expect(await versions()).toEqual([3, 1]);
        expect(await records()).toEqual([]);
        // Inject a database error after the DDL and both version statements, before cleanup.
        await expect(client.query(authSql.replace('  IF NOT (', '  RAISE EXCEPTION \'test failure after version writes\';\n  IF NOT (')))
          .rejects.toThrow('test failure after version writes');
        await client.query('ROLLBACK TO before_apply');
        expect(await versions()).toEqual([3, 1]);
        expect(await records()).toEqual([]);
        expect((await client.query(`SELECT to_regclass($1) AS relation`, [`${schema}.${apiKeys}`])).rows[0].relation).toBeNull();
        await client.query(authFirst ? authSql :
          fs.readFileSync(path.join(migrationsDir, files.find((file) => file.includes('_plugfn_v2'))!), 'utf8'));
        const afterFirst = authFirst ? [4, 1] : [3, 2];
        expect(await versions()).toEqual(afterFirst);
        const [record] = await records();
        expect(record).toBeDefined();
        await client.query(`SAVEPOINT current_shadow; UPDATE ${sibling}.${trackerName}
          SET version = CASE WHEN namespace = 'plugfn' THEN 2 ELSE 4 END WHERE namespace IN ('${authNamespace}', 'plugfn')`);
        version.mockImplementation(readVersion(trackerName));
        useAdapter('kysely');
        await expectPostgresRefusal(/Cannot verify PostgreSQL schema version tracker.*table AuthFn Sibling.*other tracker candidates: AuthFn Fixture/);
        expect(await versions()).toEqual([4, 2]);
        version.mockImplementation(readVersion(`${schema}.${trackerName}`));
        expect(await versions()).toEqual(afterFirst);
        await client.query('ROLLBACK TO current_shadow; RELEASE current_shadow');
        postgresAdapter = drizzleConfig;
        const filtered = await runCli({ mixed: true, args: ['plugfn', '--dry-run'] });
        expect(filtered.stderr).toMatch(/Cannot resume PostgreSQL migration batch.*library filter plugfn/);
        expect(filtered.stdout).not.toContain('File:');
        expect(await versions()).toEqual(afterFirst);
        process.exitCode = undefined;
        useAdapter('kysely');
        expect((await runCli({ mixed: true, args: ['plugfn'] })).stderr).toMatch(/Cannot verify PostgreSQL schema version tracker/);
        expect(await versions()).toEqual(afterFirst);
        process.exitCode = undefined;
        await client.query(`
          SAVEPOINT tracker_shadow;
          DROP TABLE ${sibling}.${trackerName};
          CREATE VIEW ${sibling}.${trackerName} AS SELECT namespace, version FROM ${schema}.${trackerName};
        `);
        const shadowed = await runCli({ mixed: true, args: ['plugfn'] });
        expect(shadowed.stderr).toMatch(/Cannot verify PostgreSQL schema version tracker.*view AuthFn Sibling.*other tracker candidates: AuthFn Fixture/);
        expect(shadowed.stdout).not.toMatch(/Generated:|File:|Writing migration/);
        expect(fs.readdirSync(migrationsDir)).toEqual(files);
        expect(await versions()).toEqual(afterFirst);
        process.exitCode = undefined;
        await client.query('ROLLBACK TO tracker_shadow; RELEASE tracker_shadow');
        postgresAdapter = drizzleConfig;
        if (authFirst) {
          plugFnCliTables = [];
          await refuseWithVersions(/Cannot resume PostgreSQL migration batch.*models differ/, afterFirst);
          await client.query(planningPath);
          useAdapter('kysely', `${schemaName}.${trackerName}`);
          plugFnCliTables = [siblingWithIndex(siblingIndex)];
          await client.query(`SAVEPOINT ordinary; DROP TABLE ${schema}."${record}"`);
          const ordinary = await runCli({ mixed: true, args: ['--dry-run'] });
          expect(ordinary.stderr).toBe('');
          expect(ordinary.stdout).toContain(`DROP INDEX ${schema}."${siblingIndex}"`);
          expect(ordinary.stdout).not.toContain(`CREATE TABLE ${schema}."${record}" ()`);
          await client.query('ROLLBACK TO ordinary');
          const interrupted = await runCli({ mixed: true, args: ['--dry-run'] });
          expect(interrupted.stderr).toBe('');
          expect(interrupted.stdout).toContain(`CREATE TABLE ${schema}."${record}" ()`);
          expect(await versions()).toEqual(afterFirst);
          postgresAdapter = drizzleConfig;
          await client.query(`SAVEPOINT claimed; DROP INDEX ${schema}.${siblingIndex}; CREATE SEQUENCE ${schema}.${siblingIndex}`);
          await refuseWithVersions(new RegExp(`${siblingIndex}.*occupied by sequence`), afterFirst);
          await client.query('ROLLBACK TO claimed');
        }
        for (const searchPath of [planningPath, reversedPath]) {
          await client.query(searchPath);
          const replay = await runCli({ mixed: true, args: ['--dry-run'] });
          expect(replay.stderr).toBe('');
          expect(replay.stdout).toContain(`CREATE TABLE ${schema}."${record}" ()`);
        }
        const pending = files.find((file) => file.includes(authFirst ? '_plugfn_v2' : `_${authNamespace}_v4`))!;
        await expectPostgresRefusal(new RegExp(`Cannot regenerate PostgreSQL migration ${pending}`));
        fs.renameSync(path.join(migrationsDir, pending), path.join(testDir, pending));
        if (!authFirst) useAdapter('kysely', `${schemaName}.${trackerName}`);
        const partialRetry = await runCli({ mixed: true });
        expect(partialRetry.stderr).toBe('');
        const retryFiles = fs.readdirSync(migrationsDir).filter((file) => !files.includes(file));
        expect(retryFiles).toEqual([expect.stringContaining(authFirst ? '_plugfn_v2' : `_${authNamespace}_v4`)]);
        const retrySql = fs.readFileSync(path.join(migrationsDir, retryFiles[0]), 'utf8');
        expect(retrySql).toContain(authFirst
          ? `DROP INDEX ${schema}."${siblingIndex}"` : `CREATE TABLE ${schema}."${apiKeys}"`);
        await client.query(reversedPath);
        if (authFirst) {
          await client.query(retrySql);
        } else {
          await expectPostgresRefusal(new RegExp(`Cannot regenerate PostgreSQL migration ${retryFiles[0]}`));
          await withKyselyMigrator(client, schemaName, async (migrator) => {
            expect((await migrator.migrateToLatest()).error).toBeUndefined();
            expect(await records()).toEqual([]);
            expect((await migrator.migrateDown()).error).toBeUndefined();
            expect(await records()).toEqual([record]);
            expect(await versions()).toEqual(afterFirst);
            expect((await migrator.migrateToLatest()).error).toBeUndefined();
          });
        }
        expect(await records()).toEqual([]);

        const { rows: [targets] } = await client.query(`
          SELECT to_regclass($1)::text AS app_table, to_regclass($2)::text AS shadow_table,
            pg_get_indexdef($3::regclass, 1, false) AS app_index,
            pg_get_indexdef($4::regclass, 1, false) AS shadow_index
        `, [`${schema}.${apiKeys}`, `${sibling}.${apiKeys}`, `${schema}.${siblingIndex}`,
          `${sibling}.${siblingIndex}`]);
        expect(targets).toEqual({ app_table: apiKeys, shadow_table: null, app_index: 'id', shadow_index: 'legacy_id' });
        await client.query('SAVEPOINT stale_file');
        await expect(client.query(authSql)).rejects.toThrow(/Cannot apply PostgreSQL migration batch.*versions changed/);
        await client.query('ROLLBACK TO stale_file');
        expect(await versions()).toEqual([4, 2]);
        const shadow = await client.query(`
          SELECT version FROM ${sibling}.${trackerName} WHERE namespace IN ($1, 'plugfn') ORDER BY namespace::text
        `, [authNamespace]);
        expect(shadow.rows).toEqual([{ version: 1 }, { version: 3 }]);
        await client.query(`SET LOCAL search_path TO ${schema}, ${sibling}`);
        const retry = await runCli({ mixed: true });
        expect(retry.stderr).toBe('');
        expect(retry.stdout).toContain('No migrations needed');
        expect(fs.readdirSync(migrationsDir).sort()).toEqual([...files.filter((file) => file !== pending), ...retryFiles].sort());
      }), 60_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL).each([
      { authFirst: true, disableTransactions: true },
      { authFirst: false, disableTransactions: true },
      { authFirst: true, disableTransactions: false },
    ])('recovers Kysely up/down history writes ($authFirst, $disableTransactions)', ({ authFirst, disableTransactions }) =>
      withPostgresFixture(async ({ client, schema, sibling, version, readVersion }) => {
        const tracker = `${sibling}.${trackerName}`;
        const receipts = `${sibling}."${postgresHistoryReceiptTable({ table: trackerName })}"`;
        const trackingName = `AuthFn Sibling ${process.pid}`;
        const namespaces = authFirst ? [authNamespace, 'plugfn'] : ['plugfn', authNamespace];
        const tables = [`${authNamespace}_api_keys`, newPlugTable];
        const before = [3, 1];
        const after = [4, 2];
        const trackerSnapshot = async () => (await client.query(
          `SELECT version::pg_catalog.int4 AS version, ctid::pg_catalog.text AS tuple FROM ${tracker} WHERE namespace IN ($1, 'plugfn') ORDER BY namespace`, [authNamespace],
        )).rows;
        const relations = async () => Promise.all(tables.map(async (name) => (await client.query(
          'SELECT pg_catalog.to_regclass($1)::pg_catalog.oid AS oid', [`${schema}."${name}"`],
        )).rows[0].oid));
        const history = async () => (await client.query(`SELECT name FROM ${sibling}.kysely_migration ORDER BY name`)).rows.map(({ name }) => name);
        const activeBatch = async () => (await client.query(
          "SELECT count(*)::int AS count FROM pg_catalog.pg_class WHERE relnamespace = $1::pg_catalog.regnamespace AND relname LIKE '_superfunctions_migration_%'",
          [sibling],
        )).rows[0].count;
        useAdapter('kysely', `${trackingName}.${trackerName}`);
        version.mockImplementation(readVersion(tracker));
        authFnCliTables = [authFnApiKeyTable];
        plugFnCliTables = [{ ...siblingSchema, modelName: newPlugTable }];
        const trackedVersions = async () => (await trackerSnapshot()).map(({ version }) => version);
        const refuseUnchanged = (diagnostic: RegExp, options?: Parameters<typeof expectPostgresRefusal>[1]) =>
          expectPostgresRefusal(diagnostic, { ...options, versions: { read: trackedVersions, expected: before } });
        if (!authFirst) {
          await client.query(`ALTER TABLE ${tracker} ALTER COLUMN version TYPE text`);
          await expectPostgresRefusal(/tracker version column AuthFn Sibling.*_superfunctions_schema_versions\.version/, {
            versions: { read: () => Promise.all([version(authNamespace), version('plugfn')]), expected: ['3', '1'] },
          });
          await client.query(`ALTER TABLE ${tracker} ALTER COLUMN version TYPE bigint USING version::pg_catalog.int8;
            UPDATE ${tracker} SET version = 9007199254740993 WHERE namespace = '${authNamespace}'`);
          await expectPostgresRefusal(/tracker version for tenant_auth.*safe integer/);
          expect(await version(authNamespace)).toBe('9007199254740993');
          await client.query(`UPDATE ${tracker} SET version = 3 WHERE namespace = '${authNamespace}'`);
        }
        if (!disableTransactions) {
          await client.query(`ALTER TABLE ${tracker} ALTER COLUMN version TYPE numeric(18, 2);
            UPDATE ${tracker} SET version = 3.01 WHERE namespace = '${authNamespace}'`);
          await expectPostgresRefusal(/tracker version for tenant_auth.*safe integer/);
          expect(await version(authNamespace)).toBe('3.01');
          await client.query(`UPDATE ${tracker} SET version = 3 WHERE namespace = '${authNamespace}'`);
        }
        for (const schemas of [`public, ${schema}`, `${schema}, public`]) {
          await client.query(`SET search_path TO ${schemas}, pg_catalog`);
          await refuseUnchanged(/Cannot verify the PostgreSQL application schema.*(?:public.*AuthFn Fixture|AuthFn Fixture.*public).*possible creation schemas/);
        }
        await client.query(`SET search_path TO pg_catalog, ${schema}`);
        await refuseUnchanged(/PostgreSQL system schema pg_catalog/);
        await client.query(`SET search_path TO ${schema}, pg_catalog`);
        await refuseUnchanged(/Cannot verify the PostgreSQL application schema.*no planned table exists in AuthFn Fixture/, { dryRun: authFirst });
        await client.query(`INSERT INTO ${tracker} VALUES ('tenant', 2, now());
          CREATE TABLE ${schema}.tenant_${newPlugTable} (id text PRIMARY KEY)`);
        await expectPostgresRefusal(/no planned table exists in AuthFn Fixture/, {
          dryRun: authFirst, setup: 'plugFn({ namespace: "tenant" });',
        });
        expect([await version(authNamespace), await version('plugfn'), await version('tenant')].map(Number)).toEqual([...before, 2]);
        plugFnCliTables.push(siblingSchema);
        await client.query(`
          CREATE TABLE ${sibling}.${plugTable} (id text PRIMARY KEY);
        `);
        for (const schemas of [`${sibling}, ${schema}`, `${schema}, ${sibling}`]) {
          await client.query(`SET search_path TO ${schemas}, pg_catalog`);
          await refuseUnchanged(/Cannot verify the PostgreSQL application schema.*(?:Fixture.*Sibling|Sibling.*Fixture).*possible creation schemas/, { dryRun: authFirst });
          const otherTracker = await client.query(`SELECT version FROM ${schema}.${trackerName}
            WHERE namespace IN ($1, 'plugfn') ORDER BY namespace`, [authNamespace]);
          expect(otherTracker.rows.map(({ version }) => version)).toEqual(before);
        }
        await client.query(`
          CREATE TABLE ${schema}.${plugTable} (id text PRIMARY KEY);
          SET search_path TO ${sibling}, ${schema}, pg_catalog;
        `);
        await refuseUnchanged(/Cannot verify the PostgreSQL application schema.*AuthFn Fixture.*AuthFn Sibling.*match/);
        await client.query(`SET search_path TO ${schema}, pg_catalog`);
        const files = await generateMixedFiles();
        expect(files).toHaveLength(2);
        const names = namespaces.map((namespace, index) => {
          const file = files.find((name) => name.includes(`_${namespace}_v`))!;
          const ordered = `${index + 1}${file}`;
          fs.renameSync(path.join(migrationsDir, file), path.join(migrationsDir, ordered));
          return path.parse(ordered).name;
        });
        let interrupt: 'InsertQueryNode' | 'DeleteQueryNode' | undefined;
        const plugin: KyselyPlugin = {
          transformQuery({ node }) {
            if (node.kind === interrupt && JSON.stringify(node).includes('"name":"kysely_migration"')) {
              throw new Error('test interruption before the migration history write');
            }
            return node;
          },
          async transformResult({ result }) { return result; },
        };
        await withKyselyMigrator(client, trackingName, async (migrator) => {
          await client.query(`CREATE COLLATION ${sibling}.test_nondeterministic (provider = icu, locale = 'und', deterministic = false)`);
          for (const [column, alteration, problem] of [
            ['operation_renamed text', '', 'column operation'],
            ['operation integer', '', 'column operation'],
            [`operation text COLLATE ${sibling}.test_nondeterministic`, '', 'column operation'],
            ['operation text', `ALTER TABLE ${receipts} ADD CONSTRAINT test_reject_receipt CHECK (false) NOT VALID`, 'constraint test_reject_receipt'],
            ['operation text', `CREATE UNIQUE INDEX test_single_receipt ON ${receipts} ((true))`, 'index test_single_receipt'],
            ['operation text', `CREATE INDEX test_receipt_expr ON ${receipts} ((1 / (length(operation) - length(operation))))`, 'index test_receipt_expr'],
            ['operation text', `ALTER TABLE ${receipts} ENABLE ROW LEVEL SECURITY`, 'row-level security'],
            ['operation text', `CREATE TABLE ${sibling}.test_receipt_child () INHERITS (${receipts})`, 'inheritance child .*test_receipt_child'],
            ['operation text', `CREATE TABLE ${sibling}.test_receipt_parent (LIKE ${receipts}) PARTITION BY LIST (namespace);
              ALTER TABLE ${sibling}.test_receipt_parent ATTACH PARTITION ${receipts} FOR VALUES IN ('test-other')`, 'partition of .*test_receipt_parent'],
          ]) {
            await client.query(`CREATE TABLE ${receipts} (namespace text NOT NULL, ${column} NOT NULL, tracker_row text NOT NULL);
              COMMENT ON TABLE ${receipts} IS '${postgresHistoryReceiptComment}'; ${alteration}`);
            const diagnostic = new RegExp(`migration history receipts at .*_superfunctions_history_.*incompatible .*${problem}`);
            await refuseUnchanged(diagnostic, { dryRun: authFirst });
            expect((await migrator.migrateUp()).error).toMatchObject({ message: expect.stringMatching(diagnostic) });
            expect((await trackerSnapshot()).map(({ version }) => version)).toEqual(before);
            expect(await relations()).toEqual([null, null]);
            await client.query(`DROP TABLE IF EXISTS ${sibling}.test_receipt_child; DROP TABLE ${receipts}; DROP TABLE IF EXISTS ${sibling}.test_receipt_parent`);
          }
          await client.query(`SET search_path TO ${sibling}, ${schema}, pg_catalog`);
          const rejectReplacements = async (step: () => ReturnType<Migrator['migrateUp']>, active: boolean) => {
            const backup = '"AuthFn Fixture Backup"';
            const oldTracker = `${sibling}.test_original_tracker`;
            const snapshot = await trackerSnapshot();
            const applied = await history();
            for (const { replace, restore, refusal, apply } of [
              {
                replace: `ALTER SCHEMA ${schema} RENAME TO ${backup}; CREATE SCHEMA ${schema}`,
                restore: `DROP SCHEMA ${schema} CASCADE; ALTER SCHEMA ${backup} RENAME TO ${schema}`,
                refusal: /recorded application schema AuthFn Fixture.*changed/,
                apply: /Cannot apply PostgreSQL migration batch.*in AuthFn Fixture.*application schema.*changed/,
              },
              {
                replace: `ALTER TABLE ${tracker} RENAME TO test_original_tracker;
                  CREATE TABLE ${tracker} (LIKE ${oldTracker} INCLUDING ALL); INSERT INTO ${tracker} SELECT * FROM ${oldTracker}`,
                restore: `DROP TABLE ${tracker}; ALTER TABLE ${oldTracker} RENAME TO ${trackerName}`,
                refusal: /recorded tracker AuthFn Sibling.*_superfunctions_schema_versions changed/,
                apply: /Cannot apply PostgreSQL migration batch.*tracker .*_superfunctions_schema_versions.*changed/,
              },
            ]) {
              await client.query(replace);
              try {
                const target = await trackerSnapshot();
                const tables = await relations();
                if (active) await expectPostgresRefusal(refusal, { dryRun: authFirst });
                expect((await step()).error).toMatchObject({ message: expect.stringMatching(apply) });
                expect(await trackerSnapshot()).toEqual(target);
                expect(await history()).toEqual(applied);
                expect(await relations()).toEqual(tables);
              } finally {
                await client.query(restore);
              }
              expect(await trackerSnapshot()).toEqual(snapshot);
            }
            if (active) {
              expect((await runCli({ mixed: true, args: ['--dry-run'] })).stderr).toBe('');
              const displaced = '"AuthFn Tracking Backup"';
              const older = `${displaced}.${trackerName}`;
              await client.query(`ALTER SCHEMA ${sibling} RENAME TO ${displaced}; CREATE SCHEMA ${sibling};
                CREATE TABLE ${tracker} (LIKE ${older} INCLUDING ALL); INSERT INTO ${tracker} SELECT * FROM ${older}`);
              try {
                await expectPostgresRefusal(/tracker AuthFn Sibling.*moved or changed.*AuthFn Tracking Backup/, { dryRun: authFirst });
                expect((await trackerSnapshot()).map(({ version }) => version)).toEqual(snapshot.map(({ version }) => version));
              } finally {
                await client.query(`DROP SCHEMA ${sibling} CASCADE; ALTER SCHEMA ${displaced} RENAME TO ${sibling}`);
              }
            }
          };
          await client.query(`UPDATE ${tracker} SET version = version + 1 WHERE namespace IN ($1, 'plugfn')`, [authNamespace]);
          expect((await migrator.migrateUp()).error).toMatchObject({ message: expect.stringContaining('tracker versions changed') });
          expect(await history()).toEqual([]);
          expect(await relations()).toEqual([null, null]);
          await client.query(`UPDATE ${tracker} SET version = version - 1 WHERE namespace IN ($1, 'plugfn')`, [authNamespace]);
          for (const up of [true, false]) {
            const step = up ? () => migrator.migrateUp() : () => migrator.migrateDown();
            const order = up ? [0, 1] : [1, 0];
            for (const [position, index] of order.entries()) {
              if (position || !up) await rejectReplacements(step, position > 0);
              const initial = await trackerSnapshot();
              const initialHistory = await history();
              const initialRelations = await relations();
              interrupt = up ? 'InsertQueryNode' : 'DeleteQueryNode';
              expect((await step()).error).toMatchObject({ message: 'test interruption before the migration history write' });
              expect(await history()).toEqual(initialHistory);
              const interrupted = await trackerSnapshot();
              const interruptedRelations = await relations();
              const table = namespaces[index] === authNamespace ? 0 : 1;
              let afterRewrite = interrupted;
              if (disableTransactions) {
                expect(interrupted[table].version).toBe((up ? after : before)[table]);
                expect(interruptedRelations[table]).toEqual(up ? expect.any(Number) : null);
                expect(await activeBatch()).toBe(position === 0 ? 1 : 0);
                await client.query(`VACUUM (FULL, FREEZE) ${tracker}`);
                afterRewrite = await trackerSnapshot();
                expect(afterRewrite[table].tuple).not.toBe(interrupted[table].tuple);
              } else {
                expect(interrupted).toEqual(initial);
                expect(interruptedRelations).toEqual(initialRelations);
              }
              interrupt = undefined;
              if (disableTransactions) await rejectReplacements(step, position === 0);
              expect((await step()).error).toBeUndefined();
              expect(await history()).toEqual(up ? names.slice(0, position + 1) : names.slice(0, index));
              if (disableTransactions) {
                expect(await trackerSnapshot()).toEqual(afterRewrite);
                expect(await relations()).toEqual(interruptedRelations);
              }
            }
            expect((await trackerSnapshot()).map(({ version }) => version)).toEqual(up ? after : before);
            expect(await activeBatch()).toBe(0);
            expect(await relations()).toEqual(up ? [expect.any(Number), expect.any(Number)] : [null, null]);
          }
        }, disableTransactions, [plugin]);
      }, false), 240_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL).each(['x', 'é'])(
      'bounds PostgreSQL constraint names and ignores shadow types (%s)', (character) => withPostgresFixture(async ({
        client, schema, schemaName, sibling, version,
      }) => {
        const table = `plugfn_${character.repeat(character === 'x' ? 53 : 27)}`;
        const column = `test_${character.repeat(character === 'x' ? 53 : 27)}`;
        const boundedKey = `${table.slice(0, character === 'x' ? 58 : 32)}_pkey`;
        const existingMarker = character === 'é' ? `, ${markerColumn} pg_catalog.text` : '';
        plugFnCliTables = [{ modelName: table, fields: { ...siblingSchema.fields, [column]: { type: 'string', unique: true }, payload: { type: 'json' } } }];
        await client.query(`
          CREATE TABLE ${tokenTable} (id pg_catalog.text PRIMARY KEY, grant_id pg_catalog.text, legacy_id pg_catalog.text${existingMarker});
          CREATE DOMAIN ${schema}.text AS pg_catalog.text CHECK (VALUE <> '${schemaName}');
          CREATE DOMAIN ${sibling}.text AS pg_catalog.text CHECK (VALUE <> '${schemaName}');
          CREATE DOMAIN ${sibling}.jsonb AS pg_catalog.jsonb CHECK (false);
          SET LOCAL search_path TO ${schema}, pg_catalog;
          CREATE SEQUENCE "${boundedKey}";
        `);
        await expectPostgresRefusal(new RegExp(`${boundedKey}.*occupied by sequence`), { dryRun: true });
        expect(await version('plugfn')).toBe(1);
        expect(await version(authNamespace)).toBe(3);
        await client.query(`DROP SEQUENCE "${boundedKey}"`);
        const files = await generateMixedFiles();
        await client.query(`SET LOCAL search_path TO ${sibling}, ${schema}, pg_catalog`);
        const sql = files.map((file) => fs.readFileSync(path.join(migrationsDir, file), 'utf8')).join('\n');
        expect(sql).toContain('"payload" pg_catalog.jsonb');
        expect(sql.includes(`ADD COLUMN "${markerColumn}"`)).toBe(!existingMarker);
        await client.query(sql);
        await client.query(`INSERT INTO ${schema}."${table}" (id, payload) VALUES ('test-id', '{}')`);
        const { rows } = await client.query(`
          SELECT conname, pg_catalog.octet_length(conname::pg_catalog.text) AS bytes FROM pg_catalog.pg_constraint
          WHERE conrelid = $1::pg_catalog.regclass AND contype IN ('p', 'u') ORDER BY contype
        `, [`${schema}."${table}"`]);
        expect(rows).toEqual([{ conname: boundedKey, bytes: Buffer.byteLength(boundedKey) }, { conname: expect.stringMatching(/_key$/), bytes: expect.any(Number) }]);
        expect(rows.every(({ bytes }) => bytes <= 63)).toBe(true);
        expect(await version(authNamespace)).toBe(4);
        expect(await version('plugfn')).toBe(2);
      }), 240_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL).each([true, false])('verifies token mapping when AuthFn applied first = %s', (authFirst) =>
      withPostgresFixture(async ({ client, schema, schemaName, sibling, version, versions, readVersion }) => {
        const drizzle = postgresAdapter!.drizzle!;
        drizzle.schema = { oauth_provider_tokens: authFirst ? pgSchema(schemaName).table(tokenTable, {}) : pgTable(tokenTable, {}) };
        plugFnCliTables = [siblingSchema];
        await client.query(`
          CREATE TABLE ${tokenTable} (id text PRIMARY KEY, grant_id text, legacy_id text);
          CREATE TABLE ${sibling}.${tokenTable} (LIKE ${tokenTable});
          SET LOCAL search_path TO ${sibling}, ${schema};
        `);
        await expectPostgresRefusal(authFirst ? /Drizzle maps to AuthFn Fixture.*search_path targets AuthFn Sibling/
          : /Cannot verify the PostgreSQL application schema.*AuthFn Fixture.*AuthFn Sibling.*match/);
        expect(await version(authNamespace)).toBe(3);
        expect(await version('plugfn')).toBe(1);
        await client.query(authFirst ? `SET LOCAL search_path TO ${schema}, ${sibling}` : `SET LOCAL search_path TO ${schema}`);
        const files = await generateMixedFiles();
        const applied = files.find((file) => file.includes(authFirst ? `_${authNamespace}_v4` : '_plugfn_v2'))!;
        await client.query(fs.readFileSync(path.join(migrationsDir, applied), 'utf8'));
        await client.query(`SET LOCAL search_path TO ${sibling}, ${schema}`);
        await expectPostgresRefusal(/AuthFn token table.*Drizzle maps to AuthFn Fixture.*search_path targets AuthFn Sibling/);
        expect(await versions()).toEqual(authFirst ? [4, 1] : [3, 2]);
        await client.query(`SET LOCAL search_path TO ${schema}, ${sibling}`);
        if (authFirst) {
          const tracker = `${schema}.${trackerName}`;
          await client.query(`SAVEPOINT test_tracker; DELETE FROM ${tracker} WHERE namespace = 'plugfn'`);
          await expectPostgresRefusal(/tracker "AuthFn Fixture.*_superfunctions_schema_versions.*missing.*plugfn/, {
            versions: { read: versions, expected: [4, 0] },
          });
          await client.query('ROLLBACK TO test_tracker');
          const originalAdapter = postgresAdapter!;
          drizzle.schema = { oauth_provider_tokens: pgTable(tokenTable, {}) };
          await client.query('SET LOCAL search_path TO public, pg_catalog');
          await expectPostgresRefusal(/AuthFn token table.*AuthFn Fixture.*not visible on search_path/, {
            dryRun: true, versions: { read: versions, expected: [4, 1] },
          });
          useAdapter('kysely', `${schemaName}.${trackerName}`);
          await expectPostgresRefusal(/AuthFn token table.*AuthFn Fixture.*not visible on search_path for the unqualified Kysely mapping/, {
            dryRun: true, versions: { read: versions, expected: [4, 1] },
          });
          await client.query(`SAVEPOINT test_shadow; ALTER TABLE ${schema}.${tokenTable} RENAME TO test_moved_tokens; SET LOCAL search_path TO ${sibling}, ${schema}`);
          await expectPostgresRefusal(/AuthFn token table AuthFn Fixture.*missing and search_path resolves AuthFn Sibling/, {
            dryRun: true, versions: { read: versions, expected: [4, 1] },
          });
          await client.query('ROLLBACK TO test_shadow');
          postgresAdapter = originalAdapter;
          drizzle.schema = { oauth_provider_tokens: pgSchema(schemaName).table(tokenTable, {}) };
          await client.query(`SAVEPOINT sibling_ddl; CREATE TABLE ${schema}.${plugTable} (id text PRIMARY KEY)`);
          const recovery = await runCli({ mixed: true, args: ['--dry-run'] });
          expect(recovery.stderr).toBe('');
          expect(recovery.stdout).toContain(`UPDATE ${schema}."${trackerName}" SET "version" = 2`);
          expect(recovery.stdout).not.toContain(`CREATE TABLE ${schema}."${plugTable}"`);
          await client.query('ROLLBACK TO test_tracker');
          const rename = `ALTER TABLE ${tracker} RENAME TO test_displaced_tracker`;
          const copy = `UPDATE ${sibling}.${trackerName} SET version = 4 WHERE namespace = '${authNamespace}'`;
          for (const [ddl, configured] of [
            [rename, trackerName],
            [rename, `${schemaName}.test_displaced_tracker`],
            [`SET LOCAL search_path TO ${sibling}, pg_catalog; DROP TABLE ${tracker}`, trackerName],
            [copy, `${sibling.slice(1, -1)}.${trackerName}`],
            [`DROP TABLE ${tracker}; ${copy}`, `${sibling.slice(1, -1)}.${trackerName}`],
          ]) {
            useAdapter('kysely', configured);
            await client.query(ddl);
            const renamed = configured.endsWith('.test_displaced_tracker');
            const replacement = configured.startsWith(sibling.slice(1, -1));
            version.mockImplementation(readVersion(renamed ? `${schema}.test_displaced_tracker` : replacement ? `${sibling}.${trackerName}` : trackerName));
            const diagnostic = renamed ? /tracker .*test_displaced_tracker.*tracker .*AuthFn Fixture.*_superfunctions_schema_versions/
              : replacement ? /tracker AuthFn Sibling.*_superfunctions_schema_versions.*tracker AuthFn Fixture.*for application schema AuthFn Fixture/
                : /tracker .*AuthFn Fixture.*_superfunctions_schema_versions/;
            await expectPostgresRefusal(diagnostic, {
              args: ['plugfn'], versions: { read: versions, expected: renamed || replacement ? [4, 1] : [3, 1] },
            });
            if (ddl === copy) expect(await Promise.all([authNamespace, 'plugfn'].map(readVersion(tracker)))).toEqual([4, 1]);
            if (replacement) {
              const independent = await runCli({ mixed: true, plugNamespace: 'tenant', args: ['plugfn', '--dry-run'] });
              expect(independent.stderr).toBe('');
              expect(independent.stdout).toMatch(/File: .*_tenant_v2\.ts/);
            }
            await client.query('ROLLBACK TO test_tracker');
          }
          postgresAdapter = originalAdapter;
          version.mockImplementation(readVersion(tracker));
          await client.query('RELEASE test_tracker');
        }
        const pending = files.find((file) => file !== applied)!;
        fs.renameSync(path.join(migrationsDir, pending), path.join(testDir, pending));
        if (!authFirst) {
          // Model a recorded batch with AuthFn's DDL already present and its version still pending.
          await client.query(`SAVEPOINT authfn_ddl;
            ALTER TABLE ${schema}.${tokenTable} ADD COLUMN ${markerColumn} text;
            CREATE INDEX ${tokenIndex} ON ${schema}.${tokenTable} (grant_id)`);
          const diagnostic = /Cannot verify PostgreSQL tracker AuthFn Fixture .*\._superfunctions_schema_versions for the version-only AuthFn upgrade of tenant_auth: tracker provenance is unavailable\. Keep the current schema and tracker versions until tracker verification is supported \(AUTH-83\)\./;
          await expectPostgresRefusal(diagnostic, { versions: { read: versions, expected: [3, 2] } });
          await client.query('ROLLBACK TO authfn_ddl; RELEASE authfn_ddl');
        }
        const replay = await runCli({ mixed: true });
        expect(replay.stderr).toBe('');
        const replayFile = fs.readdirSync(migrationsDir).find((file) => !files.includes(file))!;
        const replaySql = fs.readFileSync(path.join(migrationsDir, replayFile), 'utf8');
        expect(replaySql).toContain(`UPDATE ${schema}."${trackerName}" SET "version" = ${authFirst ? 2 : 4}`);
        await client.query(`SET LOCAL search_path TO ${sibling}, ${schema}`);
        await client.query(replaySql);
        expect(await versions()).toEqual([4, 2]);
        const shadow = await client.query(`SELECT version FROM ${sibling}.${trackerName} WHERE namespace = 'plugfn'`);
        expect(shadow.rows).toEqual([{ version: 1 }]);
      }), 60_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL).each(
      (['drizzle', 'prisma', 'kysely'] as const).flatMap((adapter) => [
        ...['standalone', 'auth-first', 'sibling-first'].map((order) => ({ adapter, order, versionOnly: 'authfn' })),
        ...['auth-first', 'sibling-first'].map((order) => ({ adapter, order, versionOnly: 'plugfn' })),
      ]),
    )('refuses an unproven tracker with version-only $versionOnly ($order, $adapter)', ({ adapter, order, versionOnly }) =>
      withPostgresFixture(async ({ client, schema, schemaName, sibling }) => {
        if (versionOnly === 'authfn') authFnCliTables = [];
        plugFnCliTables = versionOnly === 'authfn'
          ? [{ ...siblingSchema, fields: { ...siblingSchema.fields, note: { type: 'string' } } }] : [siblingSchema];
        if (adapter === 'drizzle') {
          postgresAdapter!.drizzle!.schema = { oauth_provider_tokens: pgSchema(schemaName).table(tokenTable, {}) };
        }
        if (adapter === 'kysely') useAdapter('kysely', `${schemaName}.${trackerName}`);
        if (adapter === 'prisma') useSingleSchemaPrisma({ inlineDatasources: prismaDatasource(schemaName) });
        const tracker = `${schema}.${trackerName}`;
        const original = `${schema}.test_original_tracker`;
        await client.query(`SET LOCAL search_path TO ${schema};
          CREATE TABLE ${plugTable} (id text PRIMARY KEY);
          ALTER TABLE ${tracker} RENAME TO test_original_tracker;
          CREATE TABLE ${tracker} (LIKE ${original} INCLUDING ALL);
          INSERT INTO ${tracker} SELECT * FROM ${original}`);
        const snapshot = async () => (await client.query(`
          SELECT (SELECT json_agg(row ORDER BY namespace) FROM ${original} row) AS original,
            (SELECT json_agg(row ORDER BY namespace) FROM ${tracker} row) AS selected,
            (SELECT json_agg(row ORDER BY nspname, relname) FROM (
              SELECT nspname, relname, pg_catalog.obj_description(c.oid, 'pg_class') AS comment,
                (SELECT string_agg(attname, ',' ORDER BY attnum) FROM pg_catalog.pg_attribute
                  WHERE attrelid = c.oid AND attnum > 0 AND NOT attisdropped) AS columns
              FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.oid IN ($1::regnamespace, $2::regnamespace)
            ) row) AS relations
        `, [schema, sibling])).rows[0];
        const before = await snapshot();
        expect(before.selected).toEqual(before.original);
        const operation = versionOnly === 'authfn' ? 'AuthFn upgrade of tenant_auth' : 'migration of plugfn in the AuthFn upgrade batch';
        await expectPostgresRefusal(new RegExp(`Cannot verify PostgreSQL tracker AuthFn Fixture .*\\.${trackerName}.*version-only ${operation}.*AUTH-83`), {
          args: order === 'standalone' ? ['authfn'] : [], authFirst: order === 'auth-first', dryRun: order === 'auth-first',
        });
        expect(await snapshot()).toEqual(before);
      }), 60_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL).each([true, false])('anchors a qualified pending sibling with sibling schema first = %s', (siblingFirst) =>
      withPostgresFixture(async ({ client, schema, schemaName, sibling, versions }) => {
        authFnCliTables = [];
        plugFnCliTables = [siblingWithIndex(siblingIndex), { ...siblingSchema, modelName: newPlugTable }];
        const app = pgSchema(schemaName);
        const mapping = { oauth_provider_tokens: app.table(tokenTable, {}) };
        postgresAdapter!.drizzle!.schema = { ...mapping, [plugTable]: pgTable(plugTable, {}) };
        await client.query(`CREATE TABLE ${schema}.${tokenTable} (id text PRIMARY KEY);
          UPDATE ${schema}.${trackerName} SET version = 4 WHERE namespace = '${authNamespace}';
          SET LOCAL search_path TO ${siblingFirst ? `${sibling}, ${schema}` : `${schema}, ${sibling}`}`);
        if (siblingFirst) {
          await expectPostgresRefusal(new RegExp(`schema ${sibling.slice(1, -1)}: table ${schemaName}\\..* resolves outside`), {
            versions: { read: versions, expected: [4, 1] },
          });
        }
        const pending = { ...mapping, [plugTable]: app.table(plugTable, {}) };
        if (siblingFirst) {
          postgresAdapter!.drizzle!.schema = { ...pending, [newPlugTable]: pgTable(newPlugTable, {}) };
          await expectPostgresRefusal(new RegExp(`table for plugfn\\.${newPlugTable}.*requires a schema-qualified model mapping`), {
            dryRun: true, versions: { read: versions, expected: [4, 1] },
          });
        }
        postgresAdapter!.drizzle!.schema = { ...pending, [newPlugTable]: app.table(newPlugTable, {}) };
        await client.query(`SAVEPOINT index_collision; CREATE SEQUENCE ${schema}.${siblingIndex}`);
        await expectPostgresRefusal(/test_sibling_lookup.*occupied by sequence/, { versions: { read: versions, expected: [4, 1] } });
        await client.query('ROLLBACK TO index_collision');
        const files = await generateMixedFiles();
        expect(files).toHaveLength(1);
        const sql = fs.readFileSync(path.join(migrationsDir, files[0]), 'utf8');
        expect(sql).toContain(`CREATE TABLE ${schema}."${plugTable}"`);
        expect(sql).toContain(`CREATE TABLE ${schema}."${newPlugTable}"`);
        await client.query(sql);
        expect(await versions()).toEqual([4, 2]);
        const relation = await client.query('SELECT to_regclass($1) AS app, to_regclass($2) AS sibling', [`${schema}.${plugTable}`, `${sibling}.${plugTable}`]);
        expect(relation.rows[0]).toEqual({ app: expect.any(String), sibling: null });
      }), 60_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL).each([true, false])('creates a qualified pending token table with sibling schema first = %s', (siblingFirst) =>
      withPostgresFixture(async ({ client, schema, schemaName, sibling, versions }) => {
        plugFnCliTables = [siblingSchema];
        const app = pgSchema(schemaName);
        const mapping = { [plugTable]: app.table(plugTable, {}) };
        postgresAdapter!.drizzle!.schema = { ...mapping, oauth_provider_tokens: pgTable(tokenTable, {}) };
        await client.query(`SET LOCAL search_path TO ${siblingFirst ? `${sibling}, ${schema}` : `${schema}, ${sibling}`}`);
        if (siblingFirst) {
          await expectPostgresRefusal(new RegExp(`PostgreSQL .*token table .*\\.${tokenTable}`), {
            versions: { read: versions, expected: [3, 1] },
          });
        }
        postgresAdapter!.drizzle!.schema = { ...mapping, oauth_provider_tokens: app.table(tokenTable, {}) };
        const files = await generateMixedFiles(siblingFirst);
        expect(files).toHaveLength(2);
        for (const file of files) await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
        expect(await versions()).toEqual([4, 2]);
        const checks = await client.query(`SELECT to_regclass($1) AS app, to_regclass($2) AS sibling`, [
          `${schema}.${tokenTable}`, `${sibling}.${tokenTable}`,
        ]);
        expect(checks.rows[0]).toEqual({ app: expect.any(String), sibling: null });
      }), 60_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL)('names the tracker column for an unsupported sibling version', () =>
      withPostgresFixture(async ({ client, schema, versions }) => {
        const tracker = `${schema}.${trackerName}`;
        await client.query(`ALTER TABLE ${tracker} ALTER COLUMN version TYPE text; UPDATE ${tracker} SET version = 'old' WHERE namespace = 'plugfn'`);
        await expectPostgresRefusal(/tracker version column AuthFn Fixture \d+\._superfunctions_schema_versions\.version: expected writable integer/, {
          versions: { read: versions, expected: ['3', 'old'] },
        });
      }), 60_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL)('installs AuthFn with physical DDL and no tracker row', () =>
      withPostgresFixture(async ({ client, schema, version }) => {
        await client.query(`SET LOCAL search_path TO ${schema}; DELETE FROM ${schema}.${trackerName} WHERE namespace = '${authNamespace}'`);
        authFnCliTables = [authFnApiKeyTable];
        expect((await runCli({ mixed: false })).stderr).toBe('');
        const [file] = fs.readdirSync(migrationsDir);
        await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
        expect(await version(authNamespace)).toBe(4);
        expect((await client.query('SELECT to_regclass($1) AS relation', [`${schema}.${authNamespace}_api_keys`])).rows[0].relation).toBeTruthy();
      }), 60_000);

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL).each(['drizzle', 'prisma'] as const)(
      'applies a corrected v3 fixture for %s and generates no migration on retry', (adapterType) => withPostgresFixture(async ({
        client, schemaName, schema, sibling, version,
      }) => {
        const refuseAtVersionThree = (diagnostic: RegExp, options?: Parameters<typeof expectPostgresRefusal>[1]) =>
          expectPostgresRefusal(diagnostic, { ...options, versions: { read: () => version(authNamespace), expected: 3 } });
        const otherAuthTable = 'tenant_auth_marker_fixture_sibling';
        await client.query(`
          CREATE TABLE ${tokenTable} (id text PRIMARY KEY, grant_id text, legacy_id text,
            CONSTRAINT test_unrelated_check CHECK (grant_id <> '${markerColumn}'));
          CREATE TABLE ${otherAuthTable} (id text PRIMARY KEY);
          CREATE TABLE ${sibling}.${tokenTable} (id text PRIMARY KEY);
          CREATE TYPE ${sibling}.${newPlugTable} AS ENUM ('test-status');
          CREATE DOMAIN ${sibling}.text AS pg_catalog.text CHECK (length(VALUE) < 100);
          INSERT INTO ${tokenTable} (id, legacy_id) VALUES ('test-existing-id', 'test-legacy-id');
          CREATE UNIQUE INDEX ${tokenIndex} ON ${tokenTable} (legacy_id);
          CREATE SEQUENCE ${sibling}.${tokenIndex};
          CREATE TABLE test_child (parent_id text CONSTRAINT test_token_parent_fk REFERENCES ${tokenTable}(legacy_id));
        `);
        authFnCliTables.push(siblingWithIndex(siblingIndex, otherAuthTable));
        postgresAdapter!.drizzle!.schema = { oauth_provider_tokens: pgSchema(schemaName).table(tokenTable, {}) };

        await refuseAtVersionThree(/test_token_lookup.*foreign key test_token_parent_fk/);
        await client.query('ALTER TABLE test_child DROP CONSTRAINT test_token_parent_fk');

        if (adapterType === 'prisma') {
          useSingleSchemaPrisma({ inlineDatasources: prismaDatasource(`AuthFn Sibling ${process.pid}`) });
          const prisma = postgresAdapter!.prisma!.prisma;
          prisma._engineConfig.inlineSchema = 'datasource db { schemas = ["app", "shadow"] }';
          const models = prisma._runtimeDataModel.models;
          models.Tracker.schema = schemaName;
          const connection = await connect();
          connection.rawConnection = {
            async $queryRawUnsafe(sql: string, ...params: unknown[]) {
              const result = await client.query(sql, params);
              if (result.fields.some(({ dataTypeID }) => [19, 1003].includes(dataTypeID))) {
                throw new Error('test Prisma adapter cannot decode PostgreSQL name');
              }
              return result.rows;
            },
          };
          await refuseAtVersionThree(new RegExp(`AuthFn token table: Prisma maps to .*\\.${tokenTable}.*search_path targets ${schemaName}\\.${tokenTable}`));
          models.Token.schema = `AuthFn Sibling ${process.pid}`;
          await refuseAtVersionThree(/AuthFn token table: Prisma maps to AuthFn Sibling .*search_path targets AuthFn Fixture/);
          models.Token.schema = schemaName;
          delete models.Tracker.schema;
          await refuseAtVersionThree(/Cannot verify PostgreSQL schema version tracker tracker .* for prisma/);
          const shadow = await client.query(`SELECT version FROM ${sibling}.${trackerName} WHERE namespace = $1`, [authNamespace]);
          expect(shadow.rows[0].version).toBe(3);
          useSingleSchemaPrisma({ inlineDatasources: prismaDatasource(schemaName) });
        }

        await client.query(`SET LOCAL search_path TO ${schema}, pg_catalog`);
        plugFnCliTables = [duplicateMarkerTable];
        await refuseAtVersionThree(duplicateMarkerClaim, { plugNamespace: 'tenant' });

        await client.query(`SAVEPOINT marker_index; ALTER TABLE ${tokenTable} ADD COLUMN ${markerColumn} text`);
        plugFnCliTables = [markerSiblingTable(['id', markerColumn])];
        await refuseAtVersionThree(new RegExp(markerIndexClaim), { plugNamespace: 'tenant' });
        await client.query('ROLLBACK TO marker_index; RELEASE marker_index');

        const leafIndex = 'test_partition_leaf_idx';
        const parentIndex = 'test_partition_parent_idx';
        plugFnCliTables = [siblingWithIndex(leafIndex)];
        for (const { diagnostic, ...options } of invalidConfigs) {
          await refuseAtVersionThree(diagnostic, options);
        }
        const validModels = authFnCliTables;
        authFnCliTables = ambiguousModels;
        await refuseAtVersionThree(ambiguousDiagnostic, ambiguousConfig);
        expect(await version('__tenant')).toBe(3);
        authFnCliTables = validModels;
        const marker = `ALTER TABLE ${tokenTable} ADD COLUMN ${markerColumn} text`;
        const nameCollision = (create: string) => `DROP INDEX ${tokenIndex}; ${create}`;
        const { rows: [{ server_version_num: serverVersion }] } = await client.query('SHOW server_version_num');
        const nullsNotDistinct = nameCollision(`CREATE UNIQUE INDEX ${tokenIndex} ON ${tokenTable} (legacy_id) NULLS NOT DISTINCT`);
        for (const [sql, diagnostic] of [
          [`${marker} NOT NULL DEFAULT 'test-marker'`, /placement_retired_index_id.*nullable, writable string/],
          [`${marker}; ALTER TABLE ${tokenTable} ADD COLUMN test_derived_marker text GENERATED ALWAYS AS (lower(${markerColumn})) STORED`, /generated column test_derived_marker/],
          [`CREATE INDEX test_expression_idx ON ${tokenTable} (lower(grant_id))`, /index test_expression_idx/],
          [`CREATE INDEX test_partial_expression_idx ON ${tokenTable} (lower(grant_id)) WHERE legacy_id IS NOT NULL`, /index test_partial_expression_idx/],
          [`ALTER TABLE ${tokenTable} ADD CONSTRAINT test_unverified CHECK (legacy_id <> '') NOT VALID`, /constraint test_unverified/],
          [`CREATE RULE test_write_hook AS ON UPDATE TO ${tokenTable} DO INSTEAD NOTHING`, /write rule test_write_hook/],
          [`ALTER TABLE ${tokenTable} ALTER COLUMN legacy_id SET NOT NULL;
            ALTER TABLE ${tokenTable} REPLICA IDENTITY USING INDEX ${tokenIndex}`, /replica identity index.*test_token_lookup/],
          [`ALTER TABLE ${tokenTable} ENABLE ROW LEVEL SECURITY`, /row-level security/],
          [`CREATE POLICY test_token_policy ON ${tokenTable} USING (true)`, /policy test_token_policy/],
          ...['\n', '\r', '\u2028'].map((separator) => [
            `ALTER TABLE ${tokenTable} ADD COLUMN "${lineBreakName(separator)}" text`,
            new RegExp(`column "${tokenTable}\\.test_note\\\\(?:n|r|u2028)DROP TABLE test_child; --" .*contains a line break`),
          ] as const),
          [nameCollision(`CREATE TABLE ${tokenIndex} (id text)`), /occupied by table test_token_lookup/],
          [nameCollision(`CREATE VIEW ${tokenIndex} AS SELECT 1 AS id`), /occupied by view test_token_lookup/],
          [nameCollision(`CREATE MATERIALIZED VIEW ${tokenIndex} AS SELECT 1 AS id`), /occupied by materialized view test_token_lookup/],
          [nameCollision(`CREATE INDEX ${tokenIndex} ON test_child (parent_id)`), /occupied by index test_token_lookup/],
          [nameCollision(`CREATE SEQUENCE ${tokenIndex}`), /occupied by sequence test_token_lookup/],
          [`CREATE SEQUENCE ${siblingIndex}`, /test_sibling_lookup.*occupied by sequence test_sibling_lookup/],
          [`CREATE VIEW ${plugTable} AS SELECT 1 AS id`, /table .*plugfn_test_plug_table.*plugfn migration plan.*occupied by view plugfn_test_plug_table/],
          [`CREATE TYPE ${plugTable} AS ENUM ('test-status')`, /occupied by enum type plugfn_test_plug_table/],
          [`CREATE TABLE test_partition_parent (id text NOT NULL, legacy_id text) PARTITION BY RANGE (id);
            CREATE TABLE ${plugTable} PARTITION OF test_partition_parent FOR VALUES FROM (MINVALUE) TO (MAXVALUE);
            CREATE INDEX ${parentIndex} ON ONLY test_partition_parent (legacy_id);
            CREATE INDEX ${leafIndex} ON ${plugTable} (legacy_id);
            ALTER INDEX ${parentIndex} ATTACH PARTITION ${leafIndex}`,
          /cannot replace index .*test_partition_leaf_idx attached to partitioned index .*test_partition_parent_idx/],
          [nameCollision(`CREATE FUNCTION test_trigger_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
            CREATE TRIGGER ${tokenIndex} BEFORE INSERT ON test_child FOR EACH ROW EXECUTE FUNCTION test_trigger_fn()`), /occupied by trigger test_token_lookup/],
          ...(Number(serverVersion) >= 150000
            ? [[nullsNotDistinct, /cannot replace NULLS NOT DISTINCT index .*test_token_lookup/] as const]
            : []),
        ] as const) {
          await client.query('SAVEPOINT refusal');
          await client.query(sql);
          await refuseAtVersionThree(diagnostic, { dryRun: true });
          await client.query('ROLLBACK TO refusal');
          await client.query('RELEASE refusal');
        }

        const indexId = 'é'.repeat(255);
        await client.query(`CREATE TABLE ${plugTable} (id text PRIMARY KEY)`);
        plugFnCliTables = reservedNameTables;
        const result = await runCli({ mixed: true, indexId });
        expect(result.stderr).toBe('');
        expect(result.stdout).not.toContain(`CREATE table ${otherAuthTable}`);
        if (adapterType === 'prisma') {
          authFnCliTables = [];
          const prisma = postgresAdapter!.prisma!;
          const modelMap = prisma.modelMap;
          delete prisma.modelMap;
          const authCall = 'authfn({ namespace: "__tenant" });';
          await client.query(`SAVEPOINT absent_namespace; DELETE FROM ${schema}.${trackerName} WHERE namespace = '__tenant'`);
          const unprovenTracker = /tracker .*_superfunctions_schema_versions.*version-only AuthFn upgrade of __tenant.*AUTH-83/;
          for (const expected of [0, 3]) {
            await expectPostgresRefusal(unprovenTracker, {
              args: ['authfn'], authCall, versions: { read: () => version('__tenant'), expected },
            });
            if (expected === 0) await client.query('ROLLBACK TO absent_namespace; RELEASE absent_namespace');
          }
          prisma.modelMap = modelMap;
          authFnCliTables = validModels;
        }
        const files = fs.readdirSync(migrationsDir);
        expect(files).toHaveLength(2);
        await client.query(`SET LOCAL search_path TO ${sibling}, ${schema}, pg_catalog`);
        for (const file of files) {
          const relative = adapterType === 'prisma' ? path.join(file, 'migration.sql') : file;
          await client.query(fs.readFileSync(path.join(migrationsDir, relative), 'utf8'));
        }
        const shadow = await client.query(`SELECT version FROM ${sibling}.${trackerName} WHERE namespace IN ($1, '__tenant')`, [authNamespace]);
        expect(shadow.rows.map(({ version }) => version)).toEqual([3, 3]);
        await client.query(`SET LOCAL search_path TO ${schema}, ${sibling}`);
        const { rows: reservedRows } = await client.query(`
          INSERT INTO ${newPlugTable} ("order", "user") VALUES (1, 'test-user') RETURNING "order", "user"
        `);
        expect(reservedRows).toEqual([{ order: 1, user: 'test-user' }]);
        await client.query(`INSERT INTO ${plugTable} (id, "order", "user") VALUES ('test-id', 1, 'test-user')`);
        await client.query(`UPDATE ${tokenTable} SET ${markerColumn} = $1 WHERE id = 'test-existing-id'`, [indexId]);
        await client.query(`INSERT INTO ${tokenTable} (id) VALUES ('test-default-id')`);
        const { rows } = await client.query(`SELECT ${markerColumn} FROM ${tokenTable} ORDER BY id`);
        expect(rows.map((row) => row[markerColumn])).toEqual([null, indexId]);
        const { rows: constraints } = await client.query('SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass', [tokenTable]);
        expect(constraints.map(({ conname }) => conname)).toContain('test_unrelated_check');
        const { rows: indexes } = await client.query('SELECT indexname FROM pg_indexes WHERE tablename = $1', [otherAuthTable]);
        expect(indexes.map(({ indexname }) => indexname)).toContain(siblingIndex);
        expect(await version(authNamespace)).toBe(4);
        expect(await version('plugfn')).toBe(2);
        expect(await version('__tenant')).toBe(3);

        const retry = await runCli({ mixed: true, indexId });
        expect(retry.stderr).toBe('');
        expect(retry.stdout).toContain('No migrations needed');
        expect(fs.readdirSync(migrationsDir)).toEqual(files);
      }), 240_000);
  });
});

describe('generate command migration planning', () => {
  it('returns a version-only file for outdated PostgreSQL and SQLite namespaces', () => {
    for (const dialect of ['postgres', 'sqlite'] as const) {
      const pending = createPendingMigration({
        adapterType: 'drizzle',
        dialect,
        library: { namespace: 'authfn', version: 2, tables: authFnTables },
        currentVersion: 1,
        currentTables: currentAuthFnTables(dialect),
      });

      expect(pending).not.toBeNull();
      expect(pending?.tableDiffs).toEqual([]);
      expect(pending?.migrationFile.content).toContain('From version 1 to 2');
      expect(pending?.migrationFile.content).toContain(
        'UPDATE _superfunctions_schema_versions SET version = 2',
      );
    }
  });

  it('keeps AuthFn v1 MySQL TEXT keys in place around primary and foreign keys', () => {
    const pending = createPendingMigration({
      adapterType: 'drizzle',
      dialect: 'mysql',
      library: { namespace: 'authfn', version: 2, tables: authFnTables },
      currentVersion: 1,
      currentTables: currentAuthFnTables('mysql'),
    });

    expect(pending).not.toBeNull();
    expect(pending?.tableDiffs).toEqual([]);
    expect(pending?.migrationFile.content).toContain('From version 1 to 2');
    expect(pending?.migrationFile.content).not.toContain('ALTER TABLE');
    expect(pending?.migrationFile.content).not.toContain('DROP INDEX');

    const sequential = createPendingMigration({
      adapterType: 'drizzle',
      dialect: 'mysql',
      library: { namespace: 'authfn', version: 3, tables: authFnTables },
      currentVersion: 2,
      currentTables: currentAuthFnTables('mysql'),
    });
    expect(sequential?.tableDiffs).toEqual([]);
    expect(sequential?.migrationFile.content).toContain('From version 2 to 3');
    expect(sequential?.migrationFile.content).not.toContain('ALTER TABLE');

    const v3Tables = authFnTables.map((table) => table.modelName === 'users'
      ? {
          ...table,
          fields: {
            ...table.fields,
            displayName: {
              type: 'string' as const,
              required: false,
              fieldName: 'display_name',
              maxLength: 100,
            },
          },
        }
      : table);
    const v3CurrentTables = currentAuthFnTables('mysql');
    const legacyDisplayName = column(
      'mysql',
      'authfn_users',
      'display_name',
    );
    legacyDisplayName.isNullable = true;
    v3CurrentTables[0].columns.push(legacyDisplayName);
    const intentionalV3Bound = createPendingMigration({
      adapterType: 'drizzle',
      dialect: 'mysql',
      library: { namespace: 'authfn', version: 3, tables: v3Tables },
      currentVersion: 2,
      currentTables: v3CurrentTables,
    });
    expect(intentionalV3Bound?.tableDiffs).toEqual([
      expect.objectContaining({
        tableName: 'authfn_users',
        columnChanges: [expect.objectContaining({
          column: 'display_name',
          change: 'maxLength changed from 65535 to 100',
        })],
      }),
    ]);
    expect(intentionalV3Bound?.migrationFile.content).toContain(
      'ALTER TABLE authfn_users MODIFY COLUMN display_name VARCHAR(100) NULL;',
    );

    const v3ChangedLegacyBound = authFnTables.map((table) => table.modelName === 'users'
      ? {
          ...table,
          fields: {
            ...table.fields,
            primaryEmail: { ...table.fields.primaryEmail, maxLength: 128 },
          },
        }
      : table);
    const intentionalLegacyV3Bound = createPendingMigration({
      adapterType: 'drizzle',
      dialect: 'mysql',
      library: { namespace: 'authfn', version: 3, tables: v3ChangedLegacyBound },
      currentVersion: 2,
      currentTables: currentAuthFnTables('mysql'),
    });
    expect(intentionalLegacyV3Bound?.tableDiffs).toEqual([
      expect.objectContaining({
        tableName: 'authfn_users',
        columnChanges: [expect.objectContaining({
          column: 'primary_email',
          change: 'maxLength changed from 65535 to 128',
        })],
      }),
    ]);
    expect(intentionalLegacyV3Bound?.migrationFile.content).toContain(
      'ALTER TABLE authfn_users MODIFY COLUMN primary_email VARCHAR(128) NULL;',
    );

    const kysely = createPendingMigration({
      adapterType: 'kysely',
      dialect: 'mysql',
      library: { namespace: 'authfn', version: 2, tables: authFnTables },
      currentVersion: 1,
      currentTables: currentAuthFnTables('mysql'),
    });
    expect(kysely?.migrationFile.content).toContain('.onDuplicateKeyUpdate({');
    expect(kysely?.migrationFile.content).not.toContain('.onConflict(');
  });

  it('preserves AuthFn v1 MySQL TEXT keys in a custom namespace', () => {
    const pending = createPendingMigration({
      adapterType: 'drizzle',
      dialect: 'mysql',
      library: {
        libraryName: 'authfn',
        namespace: 'authfn_tenant',
        version: 2,
        tables: authFnTables,
      },
      currentVersion: 1,
      currentTables: currentAuthFnTables('mysql', 'authfn_tenant'),
    });

    expect(pending?.tableDiffs).toEqual([]);
    expect(pending?.migrationFile.content).toContain('From version 1 to 2');
    expect(pending?.migrationFile.content).not.toContain('ALTER TABLE');
  });

  it('creates newly enabled AuthFn plugin references wide enough for legacy users', () => {
    const pending = createPendingMigration({
      adapterType: 'drizzle',
      dialect: 'mysql',
      library: {
        libraryName: 'authfn',
        namespace: 'authfn',
        version: 2,
        tables: [...authFnTables, authFnApiKeyTable],
      },
      currentVersion: 1,
      currentTables: currentAuthFnTables('mysql'),
    });

    expect(pending?.tableDiffs).toContainEqual(expect.objectContaining({
      tableName: 'authfn_api_keys',
      action: 'create',
    }));
    expect(pending?.migrationFile.content).toContain('user_id VARCHAR(767)');
    expect(pending?.migrationFile.content).toContain(
      'idx_authfn_api_keys_user_id_created_at',
    );
  });

  it('adds the nullable OAuth-provider placement marker to an AuthFn v3 database', () => {
    const tokens = createOAuthProviderSchema().find(
      (table) => table.modelName === 'oauth_provider_tokens',
    )!;
    const tableName = 'authfn_oauth_provider_tokens';
    // The v3 table: every declared column but the marker, read back as the
    // dialect reports it, so only the marker differs.
    const currentTables = (dialect: 'postgres' | 'mysql' | 'sqlite'): DatabaseTable[] => [{
      name: tableName,
      columns: Object.values(tokens.fields)
        .filter((field) => field.fieldName !== 'placement_retired_index_id')
        .map((field) => ({
          ...column(dialect, tableName, field.fieldName!, field.fieldName === 'id'),
          ...(field.type === 'date'
            ? { dataType: dialect === 'sqlite' ? 'integer' : 'timestamp', maxLength: null }
            : field.type === 'json'
              ? { dataType: dialect === 'sqlite' ? 'text' : 'json', maxLength: null }
              : dialect === 'mysql' && field.maxLength
                ? { dataType: 'varchar', maxLength: field.maxLength }
                : {}),
          isNullable: field.required !== true,
        })),
      indexes: [],
      constraints: [],
    }];

    expect(AUTHFN_SCHEMA_VERSION).toBe(5);
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const library = {
        libraryName: 'authfn',
        namespace: 'authfn',
        version: AUTHFN_SCHEMA_VERSION,
        tables: [tokens],
      };
      expect(createPendingMigration({
        adapterType: 'drizzle',
        dialect,
        library,
        currentVersion: AUTHFN_SCHEMA_VERSION,
        currentTables: currentTables(dialect),
      })).toBeNull();

      // PostgreSQL plans verify the marker against the catalog: give a clean
      // v3 table with no marker and no dependent objects.
      const postgresMarker = dialect === 'postgres'
        ? {
          schema: 'public',
          encoding: 'UTF8',
          identifierLimit: 63,
          table: currentTables(dialect)[0],
          dependencies: [],
          objects: [],
        }
        : undefined;
      const pending = createPendingMigration({
        adapterType: 'drizzle',
        dialect,
        library,
        currentVersion: 3,
        currentTables: currentTables(dialect),
        postgresMarker,
      });

      expect(pending?.tableDiffs).toEqual([expect.objectContaining({
        tableName,
        action: 'alter',
        missingColumns: ['placement_retired_index_id'],
        columnChanges: [],
      })]);
      const content = pending?.migrationFile.content ?? '';
      expect(content).toContain('From version 3 to 5');
      const addColumn = content
        .split('\n')
        .find((line) => line.includes('ADD COLUMN') && line.includes('placement_retired_index_id'));
      expect(addColumn, `${dialect}:\n${content}`).toBeDefined();
      expect(addColumn).toContain(tableName);
      expect(addColumn).not.toContain('NOT NULL');
    }
  });
});

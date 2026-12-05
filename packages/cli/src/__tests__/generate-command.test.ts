import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TableSchema } from '@superfunctions/db';
import { createPendingMigration } from '../commands/generate.js';
import type { DatabaseTable } from '../utils/introspection.js';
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
vi.mock('authfn', () => ({ getSchema: () => ({ version: 4, schemas: authFnCliTables }) }));
vi.mock('plugfn', () => ({ getSchema: () => ({ version: 2, schemas: plugFnCliTables }) }));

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
    authFnCliTables = authFnTables;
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

  async function runCli({ mixed, args = [], plugins, indexId }: {
    mixed: boolean;
    args?: string[];
    plugins?: string;
    indexId?: string;
  }) {
    const properties = [`namespace: '${authNamespace}'`];
    if (plugins) properties.push(`plugins: ${plugins}`);
    if (indexId) properties.push(`credentialPlacement: { indexId: ${JSON.stringify(indexId)} }`);
    const authInit = `authfn({ ${properties.join(', ')} });`;
    fs.writeFileSync(librariesPath, mixed ? `plugFn({});\n${authInit}` : authInit);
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

  describe('PostgreSQL retirement marker', () => {
    function connectPostgres(rawQuery: (sql: string, params?: unknown[]) => Promise<unknown>, version = getSchemaVersion) {
      authFnCliTables = [tokenSchema];
      connect.mockResolvedValue({
        dialect: 'postgres', adapter: { initialize, getSchemaVersion: version }, rawConnection: { query: rawQuery }, close,
      });
    }

    const unsafeExistingIndex = {
      name: tokenIndex, tablename: tokenTable, columns: ['legacy_id'], is_unique: true,
    };

    async function expectPostgresRefusal(diagnostic: RegExp, { dryRun = false, plugins }: { dryRun?: boolean; plugins?: string } = {}) {
      const { stdout, stderr } = await runCli({ mixed: true, args: dryRun ? ['--dry-run'] : [], plugins });
      expect(stderr).toMatch(diagnostic);
      expect(process.exitCode).toBe(1);
      expect(stdout).not.toMatch(/Generated:|File:|From version|Writing migration/);
      expect(fs.existsSync(migrationsDir)).toBe(false);
      process.exitCode = undefined;
    }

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

    it('names unresolved declarations before reading versions, even in a mixed run', async () => {
      connectPostgres(postgresMarkerFixture());
      await expectPostgresRefusal(/passwordPlugin, apiKeyPlugin, oauth\.provider.*Keep the current schema.*AUTH-68/,
        { plugins: '[passwordPlugin(), apiKeyPlugin, oauth.provider()]' });
      expect(getSchemaVersion).not.toHaveBeenCalled();
    });

    it('refuses an index name already claimed by an earlier namespace plan', async () => {
      plugFnCliTables = [{ ...tokenSchema, modelName: 'test_plug_table' }];
      connectPostgres(postgresMarkerFixture());
      await expectPostgresRefusal(/test_token_lookup.*claimed by index test_token_lookup in the plugfn migration plan/);
    });

    it.each(['drizzle', 'prisma', 'kysely'] as const)('qualifies table and index DDL for %s', async (adapterType) => {
      const raw = postgresMarkerFixture({ indexes: [unsafeExistingIndex], objects: [{ ...incomingForeignKey, constraint_name: null }] });
      connectPostgres(raw);
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      fs.writeFileSync(configPath, JSON.stringify({ ...config, adapter: { type: adapterType } }));

      const { stdout, stderr } = await runCli({ mixed: false, args: ['--dry-run'] });
      expect(stderr).toBe('');
      expect(stdout).toContain(`ALTER TABLE "Tenant.OAuth"."${tokenTable}" ADD COLUMN ${markerColumn} TEXT`);
      expect(stdout).toContain(`DROP INDEX "Tenant.OAuth"."${tokenIndex}"`);
      expect(stdout).toContain(`CREATE INDEX "${tokenIndex}" ON "Tenant.OAuth"."${tokenTable}" (grant_id)`);
      expect(stdout.indexOf(`CREATE INDEX "${tokenIndex}"`)).toBeLessThan(stdout.indexOf('Update schema version'));
      expect(fs.existsSync(migrationsDir)).toBe(false);
    });

    it.skipIf(!process.env.AUTHFN_TEST_POSTGRES_URL)('applies a corrected v3 fixture and generates no migration on retry', async () => {
      const { Client } = await import('pg');
      const client = new Client({ connectionString: process.env.AUTHFN_TEST_POSTGRES_URL, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
      await client.connect();
      const schema = `"AuthFn Fixture ${process.pid}"`;
      const sibling = `"AuthFn Sibling ${process.pid}"`;
      const version = vi.fn(async (namespace: string) => {
        const { rows } = await client.query('SELECT version FROM _superfunctions_schema_versions WHERE namespace = $1', [namespace]);
        return rows[0]?.version ?? 0;
      });
      try {
        await client.query(`BEGIN;
          CREATE SCHEMA ${schema}; CREATE SCHEMA ${sibling};
          SET LOCAL search_path TO ${schema}, ${sibling};
          CREATE TABLE _superfunctions_schema_versions (namespace text PRIMARY KEY, version integer, updated_at timestamptz);
          INSERT INTO _superfunctions_schema_versions VALUES ('${authNamespace}', 3, now());
          CREATE TABLE ${tokenTable} (id text PRIMARY KEY, grant_id text, legacy_id text,
            CONSTRAINT test_unrelated_check CHECK (grant_id <> '${markerColumn}'));
          CREATE TABLE ${sibling}.${tokenTable} (id text PRIMARY KEY);
          INSERT INTO ${tokenTable} (id, legacy_id) VALUES ('test-existing-id', 'test-legacy-id');
          CREATE UNIQUE INDEX ${tokenIndex} ON ${tokenTable} (legacy_id);
          CREATE SEQUENCE ${sibling}.${tokenIndex};
          CREATE TABLE test_child (parent_id text CONSTRAINT test_token_parent_fk REFERENCES ${tokenTable}(legacy_id));
        `);
        connectPostgres((sql, params) => client.query(sql, params), version);

        await expectPostgresRefusal(/test_token_lookup.*foreign key test_token_parent_fk/);
        expect(await version(authNamespace)).toBe(3);
        await client.query('ALTER TABLE test_child DROP CONSTRAINT test_token_parent_fk');

        const marker = `ALTER TABLE ${tokenTable} ADD COLUMN ${markerColumn} text`;
        const nameCollision = (create: string) => `DROP INDEX ${tokenIndex}; ${create}`;
        for (const [sql, diagnostic] of [
          [`${marker} NOT NULL DEFAULT 'test-marker'`, /placement_retired_index_id.*nullable, writable string/],
          [`${marker}; ALTER TABLE ${tokenTable} ADD COLUMN test_derived_marker text GENERATED ALWAYS AS (lower(${markerColumn})) STORED`, /generated column test_derived_marker/],
          [`CREATE INDEX test_expression_idx ON ${tokenTable} (lower(grant_id))`, /index test_expression_idx/],
          [`CREATE INDEX test_partial_expression_idx ON ${tokenTable} (lower(grant_id)) WHERE legacy_id IS NOT NULL`, /index test_partial_expression_idx/],
          [`ALTER TABLE ${tokenTable} ADD CONSTRAINT test_unverified CHECK (legacy_id <> '') NOT VALID`, /constraint test_unverified/],
          [`CREATE RULE test_write_hook AS ON UPDATE TO ${tokenTable} DO INSTEAD NOTHING`, /write rule test_write_hook/],
          [`ALTER TABLE ${tokenTable} ENABLE ROW LEVEL SECURITY`, /row-level security/],
          [`CREATE POLICY test_token_policy ON ${tokenTable} USING (true)`, /policy test_token_policy/],
          [nameCollision(`CREATE TABLE ${tokenIndex} (id text)`), /occupied by table test_token_lookup/],
          [nameCollision(`CREATE VIEW ${tokenIndex} AS SELECT 1 AS id`), /occupied by view test_token_lookup/],
          [nameCollision(`CREATE MATERIALIZED VIEW ${tokenIndex} AS SELECT 1 AS id`), /occupied by materialized view test_token_lookup/],
          [nameCollision(`CREATE INDEX ${tokenIndex} ON test_child (parent_id)`), /occupied by index test_token_lookup/],
          [nameCollision(`CREATE SEQUENCE ${tokenIndex}`), /occupied by sequence test_token_lookup/],
          [nameCollision(`CREATE FUNCTION test_trigger_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
            CREATE TRIGGER ${tokenIndex} BEFORE INSERT ON test_child FOR EACH ROW EXECUTE FUNCTION test_trigger_fn()`), /occupied by trigger test_token_lookup/],
        ] as const) {
          await client.query('SAVEPOINT refusal');
          await client.query(sql);
          await expectPostgresRefusal(diagnostic, { dryRun: true });
          expect(await version(authNamespace)).toBe(3);
          await client.query('ROLLBACK TO refusal');
          await client.query('RELEASE refusal');
        }

        const indexId = 'é'.repeat(255);
        await runCli({ mixed: false, indexId });
        const files = fs.readdirSync(migrationsDir);
        expect(files).toHaveLength(1);
        await client.query(`SET LOCAL search_path TO ${sibling}, ${schema}`);
        await client.query(fs.readFileSync(path.join(migrationsDir, files[0]), 'utf8'));
        await client.query(`SET LOCAL search_path TO ${schema}, ${sibling}`);
        await client.query(`UPDATE ${tokenTable} SET ${markerColumn} = $1 WHERE id = 'test-existing-id'`, [indexId]);
        await client.query(`INSERT INTO ${tokenTable} (id) VALUES ('test-default-id')`);
        const { rows } = await client.query(`SELECT ${markerColumn} FROM ${tokenTable} ORDER BY id`);
        expect(rows.map((row) => row[markerColumn])).toEqual([null, indexId]);
        const { rows: constraints } = await client.query('SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass', [tokenTable]);
        expect(constraints.map(({ conname }) => conname)).toContain('test_unrelated_check');
        expect(await version(authNamespace)).toBe(4);

        const retry = await runCli({ mixed: false, indexId });
        expect(retry.stderr).toBe('');
        expect(retry.stdout).toContain('No migrations needed');
        expect(fs.readdirSync(migrationsDir)).toEqual(files);
      } finally {
        try {
          await client.query('ROLLBACK');
        } finally {
          await client.end();
        }
      }
    }, 60_000);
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
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { TableSchema } from '@superfunctions/db';
import { AUTHFN_SCHEMA_VERSION } from '../../../../authfn/core/src/schema.js';
import { createOAuthProviderSchema } from '../../../../authfn/oauth-provider/src/store.js';
import { createPendingMigration, generateMigrations } from '../commands/generate.js';
import { createAdapterFromConfig } from '../utils/adapter-helper.js';
import type { DatabaseTable } from '../utils/introspection.js';

vi.mock('../utils/adapter-helper.js', { spy: true });
// Use this checkout's AuthFn schema instead of the CLI's published dev dependency.
vi.mock('authfn', () => import('../../../../authfn/core/src/index.js'));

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

    expect(AUTHFN_SCHEMA_VERSION).toBe(4);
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

      const pending = createPendingMigration({
        adapterType: 'drizzle',
        dialect,
        library,
        currentVersion: 3,
        currentTables: currentTables(dialect),
      });

      expect(pending?.tableDiffs).toEqual([expect.objectContaining({
        tableName,
        action: 'alter',
        missingColumns: ['placement_retired_index_id'],
        columnChanges: [],
      })]);
      const content = pending?.migrationFile.content ?? '';
      expect(content).toContain('From version 3 to 4');
      const addColumn = content
        .split('\n')
        .find((line) => line.includes('ADD COLUMN') && line.includes('placement_retired_index_id'));
      expect(addColumn, `${dialect}:\n${content}`).toBeDefined();
      expect(addColumn).toContain(tableName);
      expect(addColumn).not.toContain('NOT NULL');

      if (dialect !== 'postgres') {
        const alias = { ...currentTables(dialect)[0]!, name: tableName.toUpperCase() };
        const aliasInput = {
          adapterType: 'drizzle',
          dialect,
          library,
          currentVersion: 3,
          currentTables: [alias],
          mysqlTableNamesIgnoreCase: true,
        } satisfies Parameters<typeof createPendingMigration>[0];
        expect(createPendingMigration(aliasInput)?.tableDiffs[0]?.missingColumns).toEqual([
          'placement_retired_index_id',
        ]);
        expect(() => createPendingMigration({
          ...aliasInput, library: { ...library, tables: [] },
        })).toThrow(/migration would not add it/);
        alias.columns.push({
          ...column(dialect, alias.name, 'PLACEMENT_RETIRED_INDEX_ID'),
          isNullable: true,
          ...(dialect === 'mysql' ? { dataType: 'varchar', maxLength: 255 } : {}),
        });
        expect(createPendingMigration(aliasInput)?.migrationFile.content).not.toContain('ADD COLUMN');
      }
    }
  });
});

describe('generate-migration AuthFn v4 command', () => {
  const tokenTable = 'tenant_auth_oauth_provider_tokens';
  const markerColumn = 'placement_retired_index_id';

  it.each([
    { state: 'missing', table: tokenTable },
    { state: 'missing on an upper-case table', table: tokenTable.toUpperCase() },
    { state: 'added', table: tokenTable, marker: markerColumn },
    { state: 'added with an upper-case name', table: tokenTable, marker: markerColumn.toUpperCase() },
    { state: 'NOT NULL', table: tokenTable, marker: markerColumn, definition: 'TEXT NOT NULL' },
    { state: 'a STRICT integer', table: tokenTable, marker: markerColumn, definition: 'INTEGER' },
    { state: 'restricted by a CHECK', table: tokenTable, marker: markerColumn, definition: `TEXT CHECK /* marker length */ ((length("${markerColumn.toUpperCase()}") < 12))`, repair: true },
    { state: 'given a non-null default', table: tokenTable, marker: markerColumn, definition: "TEXT DEFAULT 'test-placement-index'", repair: true },
    ...['VIRTUAL', 'STORED'].map((kind) => ({ state: `a ${kind} generated column`, table: tokenTable, marker: markerColumn, definition: `TEXT AS (id) ${kind}` })),
    { state: 'missing on the table shadowing public', table: tokenTable, shadow: true },
    { state: 'present on the table shadowing public', table: tokenTable, shadow: true, marker: markerColumn },
    { state: 'unneeded because the provider is absent' },
  ])('handles the OAuth marker when it is $state', async ({ table, marker, definition, shadow, repair }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'authfn-v4-migration-'));
    const database = new DatabaseSync(':memory:');
    const namespace = 'tenant_auth';
    const migrationsDir = path.join(directory, 'migrations');
    const source = path.join(directory, 'auth.ts');
    const config = path.join(directory, 'superfunctions.config.json');
    const close = vi.fn(async () => {});

    try {
      database.exec(`
        CREATE TABLE _superfunctions_schema_versions (
          namespace TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT
        );
        INSERT INTO _superfunctions_schema_versions (namespace, version) VALUES ('tenant_auth', 3);
      `);
      if (table) {
        const markerSql = marker ? `, ${marker} ${definition ?? 'TEXT'}` : '';
        database.exec(`CREATE TABLE ${table} (
          id TEXT PRIMARY KEY CHECK (length(id) > 0 AND id <> '${markerColumn}')${markerSql}
        ) STRICT`);
      }
      const readVersion = (name: string) => database.prepare(
        'SELECT version FROM _superfunctions_schema_versions WHERE namespace = ?',
      ).get(name)?.version;
      fs.writeFileSync(source, `
        import { authfn } from 'authfn';
        import { authFnOAuthProviderPlugin } from '@authfn/oauth-provider';
        authfn({ namespace: '${namespace}', plugins: [${table ? 'authFnOAuthProviderPlugin()' : ''}] });
      `);
      fs.writeFileSync(config, JSON.stringify({ adapter: { type: 'drizzle' }, libraries: [source], migrationsDir }));
      const postgres = { query: async (sql: string, params: string[]) => {
        if (sql.includes('to_regclass')) {
          expect(params).toEqual([tokenTable, markerColumn]);
          return { rows: [{ schema: 'tenant' }] };
        }
        if (sql.includes('information_schema.tables')) return { rows: [{ table_name: tokenTable }] };
        const hasMarker = params[0] === 'public' ? !marker : Boolean(marker);
        return { rows: sql.includes('information_schema.columns') && hasMarker
          ? [{ column_name: markerColumn, data_type: 'text', is_nullable: 'YES' }] : [] };
      } };
      const connection = {
        dialect: shadow ? 'postgres' as const : 'sqlite' as const,
        adapter: {
          initialize: async () => {},
          getSchemaVersion: async (name: string) => readVersion(name),
        } as Awaited<ReturnType<typeof createAdapterFromConfig>>['adapter'],
        rawConnection: shadow ? postgres : database,
        close,
      };
      vi.mocked(createAdapterFromConfig).mockResolvedValueOnce(connection);

      if (table && (!marker || definition)) {
        await expect(generateMigrations(config, 'authfn')).rejects.toThrow(
          `tenant_auth_oauth_provider_tokens.placement_retired_index_id ${definition ? 'must be nullable and writable' : 'is missing'}`,
        );
        expect(fs.existsSync(migrationsDir)).toBe(false);
      } else {
        await generateMigrations(config, 'authfn');
        const migrations = fs.readdirSync(migrationsDir);
        expect(migrations).toHaveLength(1);
        const sql = fs.readFileSync(path.join(migrationsDir, migrations[0]!), 'utf8');
        expect(sql).toContain('UPDATE _superfunctions_schema_versions SET version = 4');
        expect(sql).not.toMatch(/^DROP TABLE.*oauth_provider_tokens/m);
      }
      expect(readVersion(namespace)).toBe(3);
      expect(close).toHaveBeenCalledOnce();
      if (repair) {
        database.exec(`ALTER TABLE ${table} DROP COLUMN ${markerColumn};
          ALTER TABLE ${table} ADD COLUMN ${markerColumn} TEXT DEFAULT (NULL)`);
        vi.mocked(createAdapterFromConfig).mockResolvedValueOnce(connection);
        await generateMigrations(config, 'authfn');
        database.exec(fs.readFileSync(path.join(migrationsDir, fs.readdirSync(migrationsDir)[0]!), 'utf8'));
        expect(readVersion(namespace)).toBe(4);
        expect(() => database.exec(`INSERT INTO ${table} (id) VALUES ('')`)).toThrow(/CHECK constraint/);
        database.exec(`INSERT INTO ${table} (id) VALUES ('test-token')`);
        const markerValue = () => database.prepare(`SELECT ${markerColumn} FROM ${table}`).get()?.[markerColumn];
        expect(markerValue()).toBeNull();
        const indexId = 'i'.repeat(255);
        database.prepare(`UPDATE ${table} SET ${markerColumn} = ?`).run(indexId);
        expect(markerValue()).toBe(indexId);
        expect(close).toHaveBeenCalledTimes(2);
      }
    } finally {
      database.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

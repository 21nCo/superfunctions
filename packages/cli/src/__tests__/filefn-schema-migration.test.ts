import { describe, expect, it } from 'vitest';
import { getSchema, getSchemaMap } from '../../../../filefn/server/src/schema.js';
import { createPendingMigration } from '../commands/generate.js';
import { generateKyselyMigration } from '../utils/generators.js';
import { createMigrationPlan } from '../utils/schema-diff.js';
import { generatePrismaSchemaFile } from '../utils/schema-generators.js';

describe('FileFn upload session schema', () => {
  it('generates a unique session key for new and existing tables', () => {
    const sessions = getSchemaMap().uploadSessions;
    expect(generatePrismaSchemaFile({ schemas: [sessions] } as never, 'filefn', 'filefn')).toMatch(/\n\s+idempotencyKey String\? @unique\n/);
    const tableName = 'filefn_upload_sessions';
    // Kysely's builder, or the SQL it runs on MySQL.
    const keyIndex = /createIndex\('filefn_sessions_idem_idx'\)\.on\('filefn_upload_sessions'\)\.columns\(\["idempotencyKey"\]\)\.unique\(\)|CREATE UNIQUE INDEX filefn_sessions_idem_idx ON filefn_upload_sessions \(idempotencyKey\)/g;
    for (const dialect of ['postgres', 'sqlite', 'mysql'] as const) {
      // A fresh Kysely schema: the index once (Kysely's createTable reads no field flag).
      const fresh = generateKyselyMigration(createMigrationPlan('filefn', 0, 1, [{ tableName, action: 'create' }]), [sessions], dialect);
      expect(fresh.content.match(keyIndex)).toHaveLength(1);
      // An install recorded at schema version 1 (this release's columns but
      // the admission one, no key index) is migrated through the CLI's path.
      const columns = Object.entries(sessions.fields).filter(([name]) => name !== 'admission').map(([name, field]) => ({
        dialect,
        tableName,
        columnName: field.fieldName ?? name,
        dataType: dialect === 'mysql' ? 'varchar' : 'text',
        columnType: dialect === 'mysql' ? 'varchar(255)' : undefined,
        maxLength: dialect === 'mysql' ? 255 : null,
        isNullable: !field.required,
        defaultValue: null,
        isPrimaryKey: false,
        isUnique: false,
      }));
      const existing = {
        name: tableName,
        columns,
        indexes: [{ name: 'filefn_sessions_expires_idx', tableName, columns: ['expiresAt'], isUnique: false }],
        constraints: [],
        ...(dialect === 'mysql' ? { engine: 'InnoDB', rowFormat: 'Dynamic', innodbPageSize: 16_384, serverVersion: '8.4.3', characterSetMaxBytes: 4 } : {}),
      };
      const { version, schemas } = getSchema();
      const migrated = createPendingMigration({
        adapterType: 'kysely',
        dialect,
        library: { libraryName: 'filefn', namespace: 'filefn', version, tables: schemas.filter((table) => table.modelName === 'uploadSessions') },
        currentVersion: 1,
        currentTables: [existing as never],
      });
      expect(migrated?.migrationFile.content.match(keyIndex)).toHaveLength(1);
      expect(migrated?.migrationFile.content).toContain('admission');
      // Added unquoted, so a name PostgreSQL would fold must not be used.
      for (const [name] of Object.entries(sessions.fields).filter(([field]) => !columns.some((column) => column.columnName === field))) {
        expect(name).toBe(name.toLowerCase());
      }
    }
  });
});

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
        ...(planTokenHashIndex ? { tokenHash: { type: 'string', fieldName: 'token_hash' } } : {}),
      },
      indexes: planTokenHashIndex ? [{ name: tokenHashIndex, fields: ['tokenHash'], unique: true }] : [],
    }],
  }),
}));

const namespace = 'tenant_auth';
const tokenTable = `${namespace}_${model}`;
const tokenHashIndex = 'test_unique_token_hash';
let planTokenHashIndex = false;
const checkLiteral = `it's ${marker}`;
const unrelatedCheck = `CHECK (length(id) > 0 AND id <> '${checkLiteral.replaceAll("'", "''")}')`;
// MySQL's information_schema adds an escape layer to serialized expressions.
const catalogLiteral = String.raw`_utf8mb4\'it\\\'s ${marker}\'`;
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
    planTokenHashIndex = false;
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

  function createTokens(markerDefinition?: string, { schema = 'main', replaceOnConflict = false } = {}) {
    database.exec(`CREATE TABLE ${schema}.${tokenTable} (
      id TEXT NOT NULL PRIMARY KEY ${replaceOnConflict ? 'ON CONFLICT REPLACE' : ''}
      ${unrelatedCheck}${markerDefinition ? `, ${marker} ${markerDefinition}` : ''}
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
    expect(() => database.prepare(`INSERT INTO ${tokenTable} (id) VALUES (?)`).run(checkLiteral)).toThrow(/CHECK constraint/);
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
    { name: 'positional_replace', sql: `CREATE TRIGGER positional_replace AFTER UPDATE ON ${tokenTable}
      BEGIN INSERT OR REPLACE INTO ${tokenTable} VALUES (NEW.id, NULL); END`, reason: /trigger positional_replace/ },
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

  it.each([
    {
      description: 'a temporary shadow',
      setup: `CREATE TEMP TABLE ${tokenTable.toUpperCase()} (id TEXT NOT NULL PRIMARY KEY ${unrelatedCheck})`,
      reason: /temporary table/,
      correction: `DROP TABLE temp.${tokenTable}`,
    },
    ...['VALUES (NEW.id)', 'SELECT NEW.id'].map((source) => ({
      description: `a positional trigger with ${source}`,
      setup: `CREATE TRIGGER positional_trigger AFTER UPDATE ON ${tokenTable}
        BEGIN INSERT OR IGNORE INTO "${tokenTable}" ${source}; END`,
      reason: /trigger positional_trigger/,
      correction: 'DROP TRIGGER positional_trigger',
    })),
  ])('adds the marker to the persistent SQLite table after correcting $description', async ({
    setup, reason, correction,
  }) => {
    createTokens();
    database.exec(setup);
    const tempObjects = () => database.prepare('SELECT name, sql FROM temp.sqlite_schema ORDER BY name').all();
    const before = tempObjects();
    await refuse(reason);
    expect(tempObjects()).toEqual(before);
    database.exec(correction);
    await run();
    const { files, sql } = apply();
    expect(sql).toContain(`ADD COLUMN ${marker} TEXT`);
    verifyMarkerAndCheck();
    await run();
    expect(fs.readdirSync(migrations)).toEqual(files);
  });

  it.each<{ statement: string; replaceOnConflict?: boolean; setup?: string; plannedIndex?: boolean }>([
    { statement: `INSERT INTO ${tokenTable} (id) VALUES (NEW.id)`, replaceOnConflict: true },
    { statement: `INSERT OR IGNORE INTO ${tokenTable} (id) VALUES (NEW.id)` },
    {
      statement: `DELETE FROM ${tokenTable} WHERE id = NEW.id; INSERT INTO ${tokenTable} (id) VALUES (NEW.id)`,
    },
    { statement: `DELETE FROM ${tokenTable} WHERE id = NEW.id` },
    { statement: `UPDATE ${tokenTable} SET id = NEW.id WHERE id <> NEW.id`, replaceOnConflict: true },
    { statement: `UPDATE OR IGNORE ${tokenTable} SET id = NEW.id WHERE id <> NEW.id` },
    { statement: `UPDATE ${tokenTable} SET id = NEW.id WHERE id <> NEW.id` },
    { statement: `UPDATE ${tokenTable} SET _rowid_ = NEW._rowid_ WHERE id <> NEW.id` },
    { statement: `UPDATE ${tokenTable} SET ('${marker}', id) = (NULL, NEW.id)` },
    {
      statement: `UPDATE ${tokenTable} SET ('note', aux) = (NEW.note, NEW.aux)`,
      setup: `ALTER TABLE ${tokenTable} ADD aux TEXT; CREATE UNIQUE INDEX unique_note ON ${tokenTable}(note);`,
    },
    {
      statement: `UPDATE ${tokenTable} SET note = NEW.note WHERE id <> NEW.id`,
      setup: `ALTER TABLE ${tokenTable} ADD aux TEXT;
        CREATE UNIQUE INDEX partial_aux ON ${tokenTable}(aux) WHERE note IS NOT NULL;`,
    },
    {
      statement: `UPDATE ${tokenTable} SET note = NEW.note WHERE id <> NEW.id`,
      setup: `ALTER TABLE ${tokenTable} ADD derived TEXT AS (lower(note));
        CREATE UNIQUE INDEX unique_derived ON ${tokenTable}(trim(derived));`,
    },
    {
      statement: `UPDATE ${tokenTable} SET token_hash = NEW.token_hash WHERE id <> NEW.id`,
      setup: `ALTER TABLE ${tokenTable} ADD token_hash TEXT;`,
      plannedIndex: true,
    },
  ])('rejects SQLite trigger writes that can clear the marker: $statement', async ({
    statement, replaceOnConflict, setup = '', plannedIndex = false,
  }) => {
    planTokenHashIndex = plannedIndex;
    createTokens('TEXT, note TEXT', { replaceOnConflict });
    database.exec(`${setup} CREATE TRIGGER marker_write AFTER UPDATE ON ${tokenTable} BEGIN ${statement}; END`);
    await refuse(/trigger marker_write/);
    database.exec('DROP TRIGGER marker_write');
    const corrected = objects();
    await run();
    const { files } = apply();
    const after = objects();
    if (plannedIndex) {
      expect(database.prepare(`SELECT "unique" FROM pragma_index_list(?) WHERE name = ?`)
        .get(tokenTable, tokenHashIndex)?.unique).toBe(1);
    }
    expect(after.filter(({ name }) => name !== tokenHashIndex)).toEqual(corrected);
    verifyMarkerAndCheck();
    await run();
    expect(fs.readdirSync(migrations)).toEqual(files);
  });

  it('refuses an ephemeral SQLite attachment and permits retry on main', async () => {
    database.exec("ATTACH ':memory:' AS scratch");
    createTokens('TEXT', { schema: 'scratch' });
    const attachedObjects = () => database.prepare('SELECT name, sql FROM scratch.sqlite_schema ORDER BY name').all();
    const before = attachedObjects();
    await refuse(/temporary table.*scratch/);
    expect(attachedObjects()).toEqual(before);
    database.exec('DETACH DATABASE scratch');
    createTokens();
    await run();
    apply();
    verifyMarkerAndCheck();
  });

  it('accepts SQLite bigint pragma results and preserves a non-marker UPDATE trigger', async () => {
    createTokens('TEXT');
    database.exec(`
      ALTER TABLE ${tokenTable} ADD COLUMN note TEXT;
      CREATE UNIQUE INDEX unique_normalized_id ON ${tokenTable}(lower(id));
      CREATE TRIGGER update_note AFTER UPDATE ON ${tokenTable}
        BEGIN UPDATE ${tokenTable} SET note = 'updated' WHERE id = NEW.id AND note IS NULL; END
    `);
    const raw = {
      $queryRawUnsafe: async (sql: string, ...params: string[]) => {
        const statement = database.prepare(sql);
        statement.setReadBigInts(true);
        return statement.all(...params);
      },
    };
    const before = objects();
    await run('sqlite', raw);
    apply();
    expect(objects()).toEqual(before);
    verifyMarkerAndCheck();
    expect(database.prepare(`SELECT note FROM ${tokenTable}`).get()?.note).toBe('updated');
  });

  it('checks SQLite TEMP triggers qualified to the resolved table and preserves the others', async () => {
    createTokens('TEXT');
    database.exec("ATTACH ':memory:' AS scratch");
    createTokens('TEXT', { schema: 'scratch' });
    for (const schema of ['main', 'scratch']) {
      database.exec(`CREATE TEMP TRIGGER ${schema}_marker_trigger AFTER UPDATE ON ${schema}.${tokenTable}
        WHEN NEW.${marker} IS NOT NULL BEGIN SELECT RAISE(ABORT, 'test-trigger'); END`);
    }
    const triggers = () => database.prepare("SELECT sql FROM temp.sqlite_schema WHERE type = 'trigger' ORDER BY name").all();
    const before = triggers();
    await refuse(/schema objects \(trigger main_marker_trigger\)/);
    expect(triggers()).toEqual(before);
    database.exec('DROP TRIGGER temp.main_marker_trigger');
    await run();
    apply();
    expect(triggers()).toEqual(before.slice(1));
    verifyMarkerAndCheck();
    database.exec(`INSERT INTO scratch.${tokenTable} (id) VALUES ('test-token')`);
    expect(() => database.prepare(`UPDATE scratch.${tokenTable} SET ${marker} = ?`).run(configuredIndexId))
      .toThrow(/test-trigger/);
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
    { description: 'a marker CHECK', options: { checkClause: `\`${marker}\` <> ${catalogLiteral}` }, reason: /CHECK test-check/ },
    { description: 'unreadable trigger metadata', options: { triggerGrant: false }, reason: /TRIGGER privilege/ },
    {
      description: 'a marker functional index',
      options: { functionalIndex: `lower(concat(${catalogLiteral},\`${marker}\`))` },
      reason: /index test-index/,
    },
    {
      description: 'a marker generated-column chain into an index',
      options: { generatedColumns: { derived: `concat(${catalogLiteral},\`${marker}\`)`, copied: '`derived`' }, indexedColumn: 'copied' },
      reason: /generated column derived.*generated column copied.*index test-index/,
    },
    {
      description: 'a trigger that references the marker',
      options: { trigger: `SET NEW.\`${marker}\` = NULL` },
      reason: /trigger test-trigger/,
    },
    {
      description: 'a trigger with positional replacement',
      options: { trigger: `REPLACE LOW_PRIORITY \`test-database\`.\`${tokenTable}\` VALUES (NEW.id, NULL)` },
      reason: /trigger test-trigger/,
    },
  ])('refuses MySQL advancement with $description', async ({ options, reason }) => {
    createTokens('VARCHAR(255)');
    const raw = mysqlFixture({
      existing: true, columnCharset: 'utf8mb4', tableCharset: 'utf8mb4', ...options,
    });
    await refuse(reason, 'mysql', raw);
  });

  it('permits MySQL advancement with an unrelated trigger and a serialized CHECK literal', async () => {
    createTokens('VARCHAR(255)');
    const raw = mysqlFixture({
      existing: true, columnCharset: 'utf8mb4', tableCharset: 'utf8mb4',
      trigger: 'SET NEW.id = lower(NEW.id)',
    });
    const before = objects();
    await run('mysql', raw);
    apply();
    expect(objects()).toEqual(before);
    verifyMarkerAndCheck();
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
    { kind: 'index', name: 'whole_row_predicate', columns: null },
    { kind: 'generated column', name: 'resolved_generation', columns: [marker] },
    { kind: 'trigger', name: 'resolved_trigger', columns: null },
    { kind: 'policy', name: 'resolved_policy', columns: [marker] },
    { kind: 'rule', name: 'resolved_rule', columns: [marker] },
  ])('refuses PostgreSQL $kind metadata from the table that shadows public', async (dependency) => {
    createTokens('TEXT');
    const dependencies = [dependency, { kind: 'policy', name: 'unrelated_policy', columns: ['id'] }];
    const raw = postgresFixture({ dependencies });
    await refuse(new RegExp(dependency.name), 'postgres', raw);
    dependencies.shift();
    await run('postgres', raw);
    apply();
    verifyMarkerAndCheck();
  });

  it.each([
    { description: 'temporary shadow', options: { persistence: 't' }, reason: /temporary table.*pg_temp/ },
    { description: 'inheritance parent', options: { hasChildren: true }, reason: /inheritance children/ },
    { description: 'LATIN1 with an existing marker', options: { encoding: 'LATIN1' }, reason: /database encoding.*LATIN1/ },
    {
      description: 'SQL_ASCII with a planned marker', options: { encoding: 'SQL_ASCII', existing: false },
      reason: /database encoding.*SQL_ASCII/,
    },
  ])('refuses a PostgreSQL $description and permits retry with safe catalog metadata', async ({ options, reason }) => {
    const existing = options.existing ?? true;
    createTokens(existing ? 'TEXT' : undefined);
    await refuse(reason, 'postgres', postgresFixture(options));
    const before = objects();
    await run('postgres', postgresFixture({ existing }));
    const { sql } = apply();
    expect(sql.includes(`ADD COLUMN ${marker}`)).toBe(!existing);
    if (existing) expect(objects()).toEqual(before);
    verifyMarkerAndCheck();
  });
});

function postgresFixture({
  persistence = 'p', hasChildren = false, encoding = 'UTF8', existing = true, dependencies = [] as unknown[],
} = {}) {
  return {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('to_regclass')) {
        expect(params).toEqual([tokenTable, marker]);
        expect(sql).toContain('c.relpersistence');
        if (hasChildren) expect(sql).toContain('pg_catalog.pg_inherits');
        const schema = persistence === 't' ? 'pg_temp_5' : 'tenant';
        return { rows: [{
          oid: 15, schema, relkind: 'r', relpersistence: persistence, has_marker: existing, has_children: hasChildren,
        }] };
      }
      if (sql.includes('pg_encoding_to_char')) {
        expect(sql).toContain('pg_catalog.current_database()');
        return { rows: [{ encoding }] };
      }
      if (sql.includes('objects(kind,')) {
        expect(params).toEqual([15]);
        return { rows: dependencies };
      }
      if (sql.includes('information_schema.tables')) return { rows: [{ table_name: tokenTable }] };
      if (sql.includes('information_schema.columns')) return {
        rows: ['id', ...(params[0] === 'public' || !existing ? [] : [marker])].map((name) => ({
          column_name: name, data_type: 'text', is_nullable: name === 'id' ? 'NO' : 'YES', column_default: null,
        })),
      };
      if (sql.includes('FROM pg_indexes')) {
        // node-postgres returns the catalog's name[] as text unless the query returns text[].
        const columns = sql.includes('a.attname::text') ? ['id'] : '{id}';
        return { rows: [{ name: 'token_pkey', columns, is_unique: true }] };
      }
      throw new Error(`Unexpected PostgreSQL catalog query: ${sql}`);
    },
  };
}

function mysqlFixture({
  existing, columnCharset, tableCharset, triggerGrant = true,
  checkClause = `(length(\`id\`) > 0 AND \`id\` <> ${catalogLiteral})`,
  tableAbsent = false, databaseCharset = 'utf8mb4', functionalIndex, generatedColumns = {},
  indexedColumn, trigger,
}: {
  existing: boolean; columnCharset: string | null; tableCharset: string;
  triggerGrant?: boolean; checkClause?: string; tableAbsent?: boolean; databaseCharset?: string;
  generatedColumns?: Record<string, string>; functionalIndex?: string; indexedColumn?: string; trigger?: string;
}) {
  return {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('SELECT DATABASE() AS database_name')) return [[{ database_name: 'test-database' }]];
      if (sql.includes('@@innodb_page_size')) return [[{ page_size: 16_384, server_version: '8.0.39' }]];
      if (sql.includes('AS case_mode')) return [[{
        case_mode: 1, sql_mode: 'NO_BACKSLASH_ESCAPES', database_charset: databaseCharset,
      }]];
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
        ['id', ...(existing ? [marker] : []), ...Object.keys(generatedColumns)].map((column) => ({
          column_name: column, data_type: 'varchar', column_type: 'varchar(255)', character_maximum_length: 255,
          character_set_name: column === marker ? columnCharset : tableCharset,
          is_nullable: column === 'id' ? 'NO' : 'YES', column_default: null,
          column_key: column === 'id' ? 'PRI' : '',
          generation_expression: generatedColumns[column],
          extra: generatedColumns[column] ? 'VIRTUAL GENERATED' : '',
        })),
      ];
      if (sql.includes('JOIN information_schema.CHECK_CONSTRAINTS')) return [[{ name: 'test-check', clause: checkClause }]];
      if (sql.includes('information_schema.TABLE_CONSTRAINTS')) return [[{ name: 'test-check' }]];
      if (sql.includes('EXPRESSION AS expression')) return [[{ name: 'test-index', expression: functionalIndex }]];
      if (sql.includes('information_schema.STATISTICS')) return [
        functionalIndex || indexedColumn ? [{ name: 'test-index', column_name: indexedColumn ?? null }] : [],
      ];
      if (sql.includes('information_schema.TRIGGERS')) return [
        trigger ? [{ name: 'test-trigger', statement: trigger, sql_mode: '' }] : [],
      ];
      if (sql.includes('information_schema.KEY_COLUMN_USAGE')) return [[]];
      throw new Error(`Unexpected MySQL catalog query: ${sql}`);
    },
  };
}

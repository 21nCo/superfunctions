import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { register, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Kysely, SqliteDialect } from 'kysely';
import { markerColumn, tokenIndex, tokenSchema, tokenTable } from './helpers/postgres-marker-fixture.mjs';

register('data:text/javascript,' + encodeURIComponent(`
  const cliSource = ${JSON.stringify(new URL('../src/', import.meta.url).href)};
  export function resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(cliSource) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context);
    }
    return next(specifier, context);
  }
`), import.meta.url);
const { planSQLiteAuthFnUpgrade } = await import('../src/utils/authfn-v4-sqlite-marker.ts');
const { generateDrizzleMigration, generateKyselyMigration, generatePrismaMigration } = await import('../src/utils/generators.ts');

const namespace = 'tenant_auth';
const tracker = '_superfunctions_schema_versions';
const indexId = 'é'.repeat(255);
const config = { type: 'drizzle' };
const auth = { namespace, version: 4, tables: [tokenSchema], placementIndexId: indexId };

function fixture(t, { attachment, table = tokenTable, marker = '', trackerColumns = '' } = {}) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  const schema = attachment ?? 'main';
  const dir = attachment && mkdtempSync(join(tmpdir(), 'authfn_t_749ab1bc-'));
  t.after(() => {
    db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  if (dir) db.prepare(`ATTACH DATABASE ? AS "${schema}"`).run(join(dir, 'authfn.sqlite'));
  const target = `"${schema}"."${table}"`;
  db.exec(`
    CREATE TABLE ${tracker} (namespace TEXT PRIMARY KEY, version INTEGER NOT NULL ${trackerColumns}) STRICT;
    INSERT INTO ${tracker} (namespace, version) VALUES ('${namespace}', 3);
    CREATE TABLE ${target} (
      id TEXT NOT NULL PRIMARY KEY CONSTRAINT "${markerColumn}" CHECK(length(id) > 0 AND id <> '${markerColumn}'),
      grant_id TEXT REFERENCES parent(id),
      legacy_id TEXT
      ${marker}
    ) STRICT;
    CREATE TABLE "${schema}".parent (id TEXT PRIMARY KEY);
    INSERT INTO "${schema}".parent VALUES ('test-grant');
    INSERT INTO ${target} (id, grant_id, legacy_id) VALUES ('test-first', 'test-grant', 'test-legacy');
  `);
  const version = () => db.prepare(`SELECT version FROM ${tracker}`).get().version;
  const plan = async (library = auth, adapter = config) => planSQLiteAuthFnUpgrade(db, adapter, library, version());
  const assertUnrelatedConstraints = () => {
    assert.throws(() => db.exec(`INSERT INTO ${target}(id) VALUES ('')`), /CHECK constraint/);
    assert.throws(() => db.exec(`INSERT INTO ${target}(id, grant_id) VALUES ('test-invalid', 'test-missing')`), /FOREIGN KEY constraint/);
    assert.throws(() => db.exec(`INSERT INTO "${schema}".parent VALUES ('test-grant')`), /UNIQUE constraint/);
  };
  const assertProtected = () => {
    assert.equal(version(), 3);
    assertUnrelatedConstraints();
  };
  const apply = (migration) => db.exec(migration.content);
  const assertMarkerWrites = (column = markerColumn) => {
    const values = () => db.prepare(`SELECT "${column}" AS marker FROM ${target} ORDER BY id`).all().map(({ marker }) => marker);
    db.exec(`INSERT INTO ${target}(id) VALUES ('test-second')`);
    assert.deepEqual(values(), [null, null]);
    db.prepare(`UPDATE ${target} SET "${column}" = ?`).run(indexId);
    assert.deepEqual(values(), [indexId, indexId]);
  };
  return { db, target, version, plan, apply, assertProtected, assertUnrelatedConstraints, assertMarkerWrites };
}

test('applies to the selected attached database and preserves unrelated constraints and indexes', async (t) => {
  const f = fixture(t, { attachment: 'test attachment' });
  f.db.exec(`
    CREATE TABLE main.parent (id TEXT);
    CREATE INDEX "${tokenIndex}" ON parent (id);
    CREATE UNIQUE INDEX "test attachment".test_keep ON parent (id);
    CREATE TRIGGER "test attachment".test_parent_trigger AFTER INSERT ON parent BEGIN SELECT 1; END;
  `);
  const plan = await f.plan();
  assert.equal(plan.changes[0].tableSchema, 'test attachment');
  const migration = generateDrizzleMigration(plan, auth.tables, 'sqlite');
  f.db.exec(`CREATE TABLE main.${tokenTable} (id TEXT);`);
  assert.throws(() => f.apply(migration), /AuthFn SQLite migration verification failed/);
  f.assertProtected();
  f.db.exec(`DROP TABLE main.${tokenTable};`);
  f.apply(migration);
  assert.equal(f.version(), 4);
  f.assertMarkerWrites();
  f.assertUnrelatedConstraints();
  assert.equal(f.db.prepare('SELECT tbl_name FROM main.sqlite_schema WHERE name = ?').get(tokenIndex).tbl_name, 'parent');
  assert.equal(f.db.prepare('SELECT tbl_name FROM "test attachment".sqlite_schema WHERE name = ?').get(tokenIndex).tbl_name, tokenTable);
  assert.equal(await f.plan(), undefined);
});

for (const definition of [
  `/* inline comment */ TEXT DEFAULT (NULL)`,
  `"TEXT" DEFAULT NULL`,
  `TEXT DEFAULT ((NULL))`,
  `TEXT DEFAULT (/* comment */ NULL)`,
]) {
  test(`accepts the catalog marker with ${definition}`, async (t) => {
    const f = fixture(t, { marker: `, "${markerColumn.toUpperCase()}" ${definition}` });
    f.apply(generateDrizzleMigration(await f.plan(), auth.tables, 'sqlite'));
    f.assertMarkerWrites();
    assert.equal(f.version(), 4);
  });
}

for (const [label, marker, ddl, diagnostic] of [
  ['required marker', `TEXT NOT NULL DEFAULT 'test-id'`, '', /nullable, writable text/],
  ['integer affinity', 'INTEGER', '', /nullable, writable text/],
  ['generated marker', 'TEXT AS (id)', '', /nullable, writable text/],
  ['implicit unique marker', 'TEXT UNIQUE', '', /dependent or unresolved schema object index/],
  ['marker foreign key', 'TEXT REFERENCES parent(id)', '', /dependent foreign key/],
  ['nonconstant default', 'TEXT DEFAULT (CASE WHEN random() = 0 THEN 1 ELSE NULL END)', '', /NULL default/],
  ['marker CHECK', `TEXT CHECK (length(${markerColumn}) < 10)`, '', /dependent or unresolved/],
  ['generated dependency', `TEXT, derived INT AS (length(${markerColumn}))`, '', /dependent or unresolved/],
  ['partial marker dependency', 'TEXT', `CREATE INDEX test_partial ON ${tokenTable}(id) WHERE ${markerColumn} IS NOT NULL`, /index test_partial/],
  ['trigger on the affected table', 'TEXT', `CREATE TRIGGER test_trigger AFTER UPDATE ON ${tokenTable} BEGIN SELECT 1; END`, /trigger test_trigger/],
  ['temporary table shadow', 'TEXT', `CREATE TEMP TABLE ${tokenTable}(id)`, /temporary shadow/],
]) {
  test(`refuses ${label}`, async (t) => {
    const f = fixture(t, { marker: `, ${markerColumn} ${marker}` });
    if (ddl) f.db.exec(ddl);
    await assert.rejects(f.plan(), diagnostic);
    f.assertProtected();
  });
}

for (const [kind, ddl] of [
  ['table', (name) => `CREATE TABLE ${name}(id)`],
  ['view', (name) => `CREATE VIEW ${name} AS SELECT id FROM parent`],
  ['trigger', (name) => `CREATE TRIGGER ${name} AFTER INSERT ON parent BEGIN SELECT 1; END`],
  ['index', (name) => `CREATE INDEX ${name} ON parent(id)`],
]) {
  test(`names a case-insensitive ${kind} collision`, async (t) => {
    const f = fixture(t);
    const collision = tokenIndex.toUpperCase();
    f.db.exec(ddl(collision));
    await assert.rejects(f.plan(), new RegExp(`occupied by ${kind} ${collision}`));
    f.assertProtected();
  });
}

test('uses the physical Prisma table and field names', async (t) => {
  const f = fixture(t, { table: 'OAuth Tokens' });
  const fields = Object.keys(tokenSchema.fields).map((name) => name === markerColumn ? { name, dbName: 'Retired Placement' } : { name });
  const prisma = {
    oAuthProviderToken: {},
    _runtimeDataModel: { models: { OAuthProviderToken: { dbName: 'OAuth Tokens', fields } } },
  };
  const adapter = { type: 'prisma', prisma: { prisma, modelMap: { oauth_provider_tokens: 'oAuthProviderToken' } } };
  f.apply(generatePrismaMigration(await f.plan(auth, adapter), auth.tables, 'sqlite'));
  f.assertMarkerWrites('Retired Placement');
  assert.equal(f.version(), 4);
});

test('preserves a strict Drizzle tracker timestamp and unrelated column diagnostics', async (t) => {
  const f = fixture(t, { trackerColumns: ', updated_at INTEGER NOT NULL DEFAULT 42' });
  f.db.exec(`ALTER TABLE ${f.target} ADD COLUMN test_extra TEXT;`);
  const migration = generateDrizzleMigration(await f.plan(), auth.tables, 'sqlite');
  f.apply(migration);
  assert.equal(f.version(), 4);
  assert.equal(f.db.prepare(`SELECT updated_at FROM ${tracker}`).get().updated_at, 42);
  f.assertMarkerWrites();
  assert.match(migration.content, /-- ALTER TABLE .* DROP COLUMN "test_extra"/);
});

test('preserves an unrelated FTS virtual table and its contents', async (t) => {
  const f = fixture(t);
  if (!f.db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'").get()) {
    t.skip('This node:sqlite build has no FTS5 module');
    return;
  }
  f.db.exec("CREATE VIRTUAL TABLE test_search USING fts5(body); INSERT INTO test_search VALUES ('test text');");
  f.apply(generateDrizzleMigration(await f.plan(), auth.tables, 'sqlite'));
  assert.equal(f.version(), 4);
  assert.equal(f.db.prepare("SELECT body FROM test_search WHERE test_search MATCH 'text'").get().body, 'test text');
});

test('refuses a planned unique marker index before rendering', async (t) => {
  const f = fixture(t);
  const tables = [{ ...tokenSchema, indexes: [{ name: tokenIndex, fields: [markerColumn], unique: true }] }];
  await assert.rejects(f.plan({ ...auth, tables }), /dependent or unresolved schema object index/);
  f.assertProtected();
  assert.equal(f.db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE name = ?').get(tokenTable, markerColumn), undefined);
});

test('rolls back SQL that removes or constrains the marker after the addition', async (t) => {
  const f = fixture(t);
  const migration = generateDrizzleMigration(await f.plan(), auth.tables, 'sqlite');
  for (const unsafe of [
    `ALTER TABLE ${f.target} DROP COLUMN "${markerColumn}";`,
    `CREATE UNIQUE INDEX test_unsafe ON "${tokenTable}"("${markerColumn}");`,
    `CREATE TRIGGER test_external AFTER UPDATE ON parent BEGIN UPDATE ${tokenTable} SET "${markerColumn}" = NULL; END;`,
    `CREATE VIEW test_external AS SELECT "${markerColumn}" FROM ${tokenTable};`,
  ]) {
    const content = migration.content.replace(`ADD COLUMN "${markerColumn}" TEXT;`, `ADD COLUMN "${markerColumn}" TEXT;\n${unsafe}`);
    assert.notEqual(content, migration.content);
    assert.throws(() => f.apply({ content }), /AuthFn SQLite migration verification failed/);
    f.assertProtected();
  }
  f.apply(migration);
  f.assertMarkerWrites();
  assert.equal(f.version(), 4);
});

for (const [label, drift, repair] of [
  [
    'an incompatible marker and ignored CHECKs',
    (target) => `ALTER TABLE ${target} ADD COLUMN "${markerColumn}" INTEGER; PRAGMA ignore_check_constraints = ON;`,
    (target) => `ALTER TABLE ${target} DROP COLUMN "${markerColumn}"; PRAGMA ignore_check_constraints = OFF;`,
  ],
  [
    'a missing tracker',
    () => `ALTER TABLE ${tracker} RENAME TO tracker_unavailable;`,
    () => `ALTER TABLE tracker_unavailable RENAME TO ${tracker};`,
  ],
]) {
  test(`rolls back after ${label} when the SQL runner continues after errors`, async (t) => {
    const f = fixture(t);
    const migration = generateDrizzleMigration(await f.plan(), auth.tables, 'sqlite');
    f.db.exec(drift(f.target));
    const errors = [];
    const sql = migration.content.split('\n').filter((line) => !line.startsWith('--')).join('\n');
    for (const statement of sql.split(/;\n|;$/).filter(Boolean)) {
      try {
        f.db.exec(statement);
      } catch (error) {
        errors.push(error.message);
      }
    }
    assert.ok(errors.some((message) => message.includes('AuthFn SQLite migration verification failed')));
    f.db.exec(repair(f.target));
    f.assertProtected();
    assert.equal(f.db.prepare('SELECT name FROM sqlite_schema WHERE name = ?').get(tokenIndex), undefined);
    assert.equal(f.db.prepare('SELECT 1 FROM pragma_table_xinfo(?) WHERE name = ?').get(tokenTable, markerColumn), undefined);
    f.apply(generateDrizzleMigration(await f.plan(), auth.tables, 'sqlite'));
    assert.equal(f.version(), 4);
    f.assertMarkerWrites();
  });
}

test('refuses to remove a foreign-key parent key and allows a corrected retry', async (t) => {
  const f = fixture(t);
  f.db.exec(`
    CREATE UNIQUE INDEX ${tokenIndex} ON ${tokenTable}(legacy_id);
    CREATE TABLE child (parent_id TEXT REFERENCES ${tokenTable}(legacy_id));
  `);
  await assert.rejects(f.plan(), /invalidate an incoming foreign key on child/);
  f.assertProtected();
  f.db.exec("INSERT INTO child VALUES ('test-legacy')");
  assert.throws(() => f.db.exec("INSERT INTO child VALUES ('test-missing')"), /FOREIGN KEY constraint/);
  f.db.exec(`CREATE UNIQUE INDEX test_alternate ON ${tokenTable}(legacy_id);`);
  f.apply(generateDrizzleMigration(await f.plan(), auth.tables, 'sqlite'));
  assert.equal(f.version(), 4);
  f.assertMarkerWrites();
  f.db.exec("INSERT INTO child VALUES ('test-legacy')");
  assert.throws(() => f.db.exec("INSERT INTO child VALUES ('test-missing')"), /FOREIGN KEY constraint/);
});

test('Kysely rollback restores the original partial unique predicate in the attachment', async (t) => {
  const f = fixture(t, { attachment: 'data' });
  const original = `CREATE UNIQUE INDEX ${tokenIndex.toUpperCase()} ON ${tokenTable}(legacy_id) WHERE grant_id IS NOT NULL`;
  f.db.exec(original.replace('INDEX ', 'INDEX data.'));
  const plan = await f.plan();
  const { content } = generateKyselyMigration(plan, auth.tables, 'sqlite');
  const source = stripTypeScriptTypes(content.replace("'kysely'", JSON.stringify(import.meta.resolve('kysely'))));
  const migration = await import('data:text/javascript,' + encodeURIComponent(source));
  const database = {
    // Kysely's driver takes a parameter array. node:sqlite takes positional arguments.
    prepare: (sql) => ({ run: (params) => f.db.prepare(sql).run(...params) }),
    close: () => {},
  };
  const kysely = new Kysely({ dialect: new SqliteDialect({ database }) });
  t.after(() => kysely.destroy());
  await kysely.transaction().execute(migration.up);
  assert.equal(f.version(), 4);
  f.assertMarkerWrites();
  await kysely.transaction().execute(migration.down);
  assert.equal(f.version(), 3);
  assert.equal(f.db.prepare('SELECT sql FROM data.sqlite_schema WHERE name = ? COLLATE NOCASE').get(tokenIndex).sql, original);
  f.db.exec(`INSERT INTO ${f.target}(id, legacy_id) VALUES ('test-outside', 'test-legacy')`);
  assert.throws(() => f.db.exec(`INSERT INTO ${f.target}(id, legacy_id, grant_id)
    VALUES ('test-inside', 'test-legacy', 'test-grant')`), /UNIQUE constraint/);
});

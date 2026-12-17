import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { markerColumn, tokenIndex, tokenSchema, tokenTable } from './helpers/postgres-marker-fixture.mjs';
import {
  addVirtualTable, assertConstraintsHold, auth, drizzleAdapter, indexId, namespace, plannerFixture, removeVirtualTable, tracker,
} from './helpers/sqlite-planner-fixture.mjs';

// The fixture helper registers the loader that maps the CLI's .js imports to its TypeScript sources.
const { resolveSQLiteAuthFnTarget } = await import('../src/utils/authfn-v4-sqlite-target.ts');
const { assertSQLiteVerifiedSiblings, planSQLiteAuthFnUpgrade } = await import('../src/utils/authfn-v4-sqlite-marker.ts');
const { generateDrizzleMigration, generateKyselyMigration, generatePrismaMigration } = await import('../src/utils/generators.ts');
const { createMigrationPlan, diffTables } = await import('../src/utils/schema-diff.ts');

const verificationFailed = /AuthFn SQLite migration verification failed/;
/** Drizzle wraps the SQLite error in its own; match either. */
const failedVerification = (error) => verificationFailed.test(`${error.message} ${error.cause?.message ?? ''}`);
/** The catalog without the bookkeeping tables the migration runners create for themselves. */
const catalogOf = (f) => JSON.stringify(JSON.parse(f.catalog()).map((objects) =>
  objects.filter(({ tbl_name }) => !/^(kysely_migration|kysely_migration_lock|__drizzle_migrations)$/.test(tbl_name))));
const renderers = { drizzle: generateDrizzleMigration, kysely: generateKyselyMigration, prisma: generatePrismaMigration };

/** Generate as the command does: resolve the target, plan and prove it, and render it; null when already at v4. */
async function generate(f, runner, { library = auth, adapter = drizzleAdapter(), connection = f.db } = {}) {
  const target = await resolveSQLiteAuthFnTarget(connection, adapter, library, f.version());
  if (target.version >= 4) return null;
  const { plan } = await planSQLiteAuthFnUpgrade(connection, adapter, library, target);
  return { plan, migration: renderers[runner](plan, library.tables, 'sqlite') };
}

/** The Kysely Migrator, with Kysely's SQLite dialect on the fixture connection. */
async function kyselyRunner(t, f, migration) {
  const source = stripTypeScriptTypes(migration.content.replace("'kysely'", JSON.stringify(import.meta.resolve('kysely'))));
  const module = await import('data:text/javascript,' + encodeURIComponent(source));
  const database = {
    // Kysely's driver passes a parameter array; node:sqlite takes positional values.
    prepare: (sql) => {
      const statement = f.db.prepare(sql);
      return { reader: /^\s*(select|with|pragma)\b/i.test(sql), all: (params) => statement.all(...params), run: (params) => statement.run(...params) };
    },
    close: () => {},
  };
  const db = new Kysely({ dialect: new SqliteDialect({ database }) });
  t.after(() => db.destroy());
  const migrator = new Migrator({ db, provider: { getMigrations: async () => ({ [migration.filename.replace(/\.ts$/, '')]: module }) } });
  const run = async (step) => {
    const { error } = await step();
    if (error) throw error;
  };
  return { up: () => run(() => migrator.migrateToLatest()), down: () => run(() => migrator.migrateDown()), module, db };
}

/** drizzle-orm's SQLite migrator, reading the file from a migrations folder with its journal. */
function drizzleRunner(t, f, migration) {
  const folder = mkdtempSync(join(tmpdir(), 'authfn-sqlite-drizzle-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'meta'));
  writeFileSync(join(folder, migration.filename), migration.content);
  const tag = migration.filename.replace(/\.sql$/, '');
  writeFileSync(join(folder, 'meta', '_journal.json'),
    JSON.stringify({ version: '7', dialect: 'sqlite', entries: [{ idx: 0, version: '6', when: 1, tag, breakpoints: true }] }));
  // better-sqlite3's statement interface over node:sqlite.
  const client = {
    prepare: (sql) => {
      const statement = f.db.prepare(sql);
      return {
        run: (...params) => statement.run(...params),
        all: (...params) => statement.all(...params),
        get: (...params) => statement.get(...params),
        raw: () => ({
          all: (...params) => statement.all(...params).map(Object.values),
          get: (...params) => { const row = statement.get(...params); return row && Object.values(row); },
        }),
      };
    },
  };
  return { up: async () => migrate(drizzle({ client }), { migrationsFolder: folder }) };
}

/**
 * prisma migrate deploy runs migration.sql as one script that stops at the first error, then closes its connection,
 * which rolls back a transaction the script left open.
 */
function runScript(f, content) {
  try {
    f.db.exec(content);
  } catch (error) {
    try {
      f.db.exec('ROLLBACK');
    } catch {
      // The script's own ROLLBACK already ended the transaction.
    }
    throw error;
  }
}
function prismaRunner(_t, f, migration) {
  return { up: async () => runScript(f, migration.content) };
}

const runners = { kysely: kyselyRunner, drizzle: drizzleRunner, prisma: prismaRunner };

/** The marker stores and returns the configured ID; a new row starts with no marker. */
function assertMarkerWrites(f, column = markerColumn) {
  const row = `test-marker-${Math.random().toString(16).slice(2)}`;
  f.db.prepare(`INSERT INTO ${f.target} (id) VALUES (?)`).run(row);
  assert.equal(f.db.prepare(`SELECT "${column}" AS marker FROM ${f.target} WHERE id = ?`).get(row).marker, null);
  f.db.prepare(`UPDATE ${f.target} SET "${column}" = ? WHERE id = ?`).run(indexId, row);
  assert.equal(f.db.prepare(`SELECT "${column}" AS marker FROM ${f.target} WHERE id = ?`).get(row).marker, indexId);
}

const hasMarker = (f) => Boolean(f.db.prepare(`SELECT 1 FROM pragma_table_xinfo(?, ?) WHERE name = ?`).get(tokenTable, f.schema, markerColumn));

/** Nothing of the migration remains: tracker at v3, catalog as before, constraints in force. */
function assertV3Intact(f, before) {
  assert.equal(f.version(), 3);
  assert.equal(catalogOf(f), before);
  assertConstraintsHold(f);
}

// Acceptance 1: each supported runner applies the generated migration; regeneration and reapplication change nothing.
for (const runner of Object.keys(runners)) {
  for (const attachment of runner === 'prisma' ? [undefined] : [undefined, 'test attachment']) {
    test(`1. ${runner} applies the verified v3-to-v4 migration in ${attachment ?? 'main'}, idempotently`, async (t) => {
      const f = plannerFixture(t, { attachment });
      const { migration } = await generate(f, runner);
      const apply = await runners[runner](t, f, migration);
      await apply.up();
      assert.equal(f.version(), 4);
      assert.ok(hasMarker(f));
      assertMarkerWrites(f);
      assertConstraintsHold(f);
      assert.equal(f.db.prepare(`SELECT tbl_name FROM "${f.schema}".sqlite_schema WHERE name = ?`).get(tokenIndex).tbl_name, tokenTable);
      assert.equal(f.db.prepare(`SELECT count(*) AS n FROM temp.sqlite_schema`).get().n, 0);

      const after = f.catalog();
      assert.equal(await generate(f, runner), null);
      // Prisma records the applied migration and does not run it again; rerunning the script by hand is rolled back.
      if (runner === 'prisma') assert.throws(() => runScript(f, migration.content), verificationFailed);
      else await apply.up();
      assert.equal(f.version(), 4);
      assert.equal(f.catalog(), after);
      assertMarkerWrites(f);
    });
  }
}

test('1. the Prisma mapping resolves the physical table, marker and tracker columns the migration writes', async (t) => {
  const f = plannerFixture(t);
  f.db.exec(`ALTER TABLE ${tokenTable} RENAME TO "OAuth Tokens"; ALTER TABLE ${tracker} RENAME COLUMN version TO "schema version";`);
  const prisma = {
    $queryRawUnsafe: async (sql, ...params) => f.db.prepare(sql).all(...params),
    oAuthProviderToken: {},
    schemaVersion: {},
    _runtimeDataModel: { models: {
      OAuthProviderToken: { dbName: 'OAuth Tokens', fields: Object.keys(tokenSchema.fields)
        .map((name) => (name === markerColumn ? { name, dbName: 'Retired Placement' } : { name })) },
      SchemaVersion: { dbName: tracker, fields: [{ name: 'namespace' }, { name: 'version', dbName: 'schema version' }] },
    } },
  };
  const adapter = { type: 'prisma', prisma: { prisma, modelMap: { oauth_provider_tokens: 'oAuthProviderToken' }, schemaVersionsTable: 'schemaVersion' } };
  const version = () => f.db.prepare(`SELECT "schema version" AS v FROM ${tracker}`).get().v;
  const target = await resolveSQLiteAuthFnTarget(prisma, adapter, auth, version());
  const { plan } = await planSQLiteAuthFnUpgrade(prisma, adapter, auth, target);
  f.db.exec(generatePrismaMigration(plan, auth.tables, 'sqlite').content);
  assert.equal(version(), 4);
  f.db.prepare('UPDATE "OAuth Tokens" SET "Retired Placement" = ?').run(indexId);
  assert.equal(f.db.prepare('SELECT "Retired Placement" AS m FROM "OAuth Tokens"').get().m, indexId);
});

// Acceptance 2: rolling back an index replacement restores the original partial unique index; a retry succeeds.
test('2. the Kysely down step restores the replaced partial unique index, and the retry writes the configured ID', async (t) => {
  const f = plannerFixture(t, { attachment: 'data' });
  const original = `CREATE UNIQUE INDEX ${tokenIndex.toUpperCase()} ON ${tokenTable}(legacy_id) WHERE grant_id IS NOT NULL`;
  f.db.exec(original.replace('INDEX ', 'INDEX data.'));
  const before = catalogOf(f);
  const { plan, migration } = await generate(f, 'kysely');
  assert.equal(plan.changes[0].changedIndexes?.[0]?.name, tokenIndex);
  const kysely = await kyselyRunner(t, f, migration);
  await kysely.up();
  assert.equal(f.version(), 4);
  assertMarkerWrites(f);
  await kysely.down();
  assert.equal(f.version(), 3);
  assert.equal(catalogOf(f), before);
  assert.equal(f.db.prepare('SELECT sql FROM data.sqlite_schema WHERE name = ? COLLATE NOCASE').get(tokenIndex).sql, original);
  // Uniqueness holds only where the predicate does.
  f.db.exec(`INSERT INTO ${f.target} (id, legacy_id) VALUES ('test-outside-1', 'test-legacy'), ('test-outside-2', 'test-legacy')`);
  assert.throws(() => f.db.exec(`INSERT INTO ${f.target} (id, legacy_id, grant_id) VALUES ('test-inside-1', 'test-shared', 'test-grant'),
    ('test-inside-2', 'test-shared', 'test-grant')`), /UNIQUE constraint/);

  await kysely.up();
  assert.equal(f.version(), 4);
  f.db.prepare(`UPDATE ${f.target} SET "${markerColumn}" = ? WHERE id = 'test-first'`).run(indexId);
  assert.equal(f.db.prepare(`SELECT "${markerColumn}" AS m FROM ${f.target} WHERE id = 'test-first'`).get().m, indexId);
});

test('2. a Kysely retry after the migration committed but its history write failed completes the history', async (t) => {
  const f = plannerFixture(t);
  const { migration } = await generate(f, 'kysely');
  const kysely = await kyselyRunner(t, f, migration);
  // The migration commits, then the Migrator fails before recording it.
  await kysely.module.up(kysely.db);
  assert.equal(f.version(), 4);
  const after = catalogOf(f);
  await kysely.up();
  assert.equal(f.version(), 4);
  assert.equal(catalogOf(f), after);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM kysely_migration').get().n, 1);
  assertMarkerWrites(f);
});

// Acceptance 3 (AUTH-71 amendment case 2): SQL after the verified marker step that drops, renames or recreates the marker.
for (const runner of ['prisma', 'drizzle', 'kysely']) {
  test(`3. ${runner}: SQL that drops, renames or recreates the marker after the verified step is rolled back with v3 intact`, async (t) => {
    const f = plannerFixture(t);
    const { migration } = await generate(f, runner);
    const added = `ADD COLUMN "${markerColumn}" TEXT;`;
    const unsafe = [
      `ALTER TABLE "main"."${tokenTable}" DROP COLUMN "${markerColumn}";`,
      `ALTER TABLE "main"."${tokenTable}" RENAME COLUMN "${markerColumn}" TO "test_renamed";`,
      `ALTER TABLE "main"."${tokenTable}" DROP COLUMN "${markerColumn}"; ALTER TABLE "main"."${tokenTable}" ADD COLUMN "${markerColumn}" INTEGER;`,
      `CREATE UNIQUE INDEX "main"."test_unsafe" ON "${tokenTable}" ("${markerColumn}");`,
      `CREATE VIEW "main"."test_unsafe" AS SELECT "${markerColumn}" FROM "${tokenTable}";`,
    ];
    // Right after the marker is added, after the last DDL statement, and after the tracker update.
    const positions = [
      (content, sql) => content.replace(added, `${added} ${separate(sql, true)}`),
      (content, sql) => content.replace(/(INSERT OR \w+ INTO \S+ VALUES \(2,)/, `${separate(sql, false)} $1`),
      (content, sql) => content.replace(/(INSERT OR \w+ INTO \S+ VALUES \(3,)/, `${separate(sql, false)} $1`),
    ];
    // Each runner's own statement separator: Drizzle runs one statement per breakpoint, Kysely one per sql call.
    const breakpoint = '\n--> statement-breakpoint\n';
    const separate = (sql, after) => runner === 'drizzle' ? (after ? breakpoint : '') + sql.replaceAll('; ', `;${breakpoint}`) + (after ? '' : breakpoint)
      : runner === 'kysely' ? `\`.execute(db); await sql\`${sql.replaceAll('; ', '`.execute(db); await sql`')}\`.execute(db); await sql\``
        : sql;
    for (const sql of unsafe) {
      for (const position of positions) {
        const before = catalogOf(f);
        const content = position(migration.content, sql).replaceAll('await sql``.execute(db);', '');
        assert.notEqual(content, migration.content);
        const apply = await runners[runner](t, f, { ...migration, content, filename: migration.filename.replace(/^\d+/, String(Math.random()).slice(2)) });
        await assert.rejects(apply.up(), failedVerification);
        assertV3Intact(f, before);
      }
    }
    const apply = await runners[runner](t, f, migration);
    await apply.up();
    assert.equal(f.version(), 4);
    assertMarkerWrites(f);
  });
}

// Acceptance 4: sibling plans in the same batch.
test('4. sibling mutations of the token table or tracker row are refused; disjoint libraries and commented drops are not', async (t) => {
  const f = plannerFixture(t);
  f.db.exec(`ALTER TABLE ${tracker} ADD COLUMN updated_at TEXT`);
  const { plan, migration } = await generate(f, 'prisma');
  const other = { modelName: 'test_items', fields: { id: { type: 'string', required: true } } };
  const sibling = (name, changes) => createMigrationPlan(name, 0, 1, changes);
  const disjoint = sibling('test_other', diffTables([other], [], 'test_other'));
  const commentedDrops = sibling('test_drops', [{ tableName: tokenTable, action: 'drop' }, { tableName: tracker.toUpperCase(), action: 'drop' }]);
  const commentOnly = sibling('test_comments', [{ tableName: tokenTable, action: 'alter', extraColumns: ['test_extra'], missingColumns: [] }]);
  const batch = (...plans) => plans.map((entry) => ({ plan: entry, tables: entry === disjoint ? [other] : auth.tables }));
  assertSQLiteVerifiedSiblings(batch(plan, disjoint, commentedDrops, commentOnly));
  const indexed = { modelName: 'test_indexed', fields: { id: { type: 'string', required: true } }, indexes: [{ name: tokenIndex.toUpperCase(), fields: ['id'] }] };
  const sharedIndex = sibling('test_indexed', diffTables([indexed], [], 'test_indexed'));
  assert.throws(() => assertSQLiteVerifiedSiblings([{ plan, tables: auth.tables }, { plan: sharedIndex, tables: [indexed] }]),
    new RegExp(`also creates index ${tokenIndex}`));
  // An index named like an affected table, and numeric namespaces SQLite would compare as numbers.
  const tableNamed = { ...indexed, indexes: [{ name: tokenTable, fields: ['id'] }] };
  assert.throws(() => assertSQLiteVerifiedSiblings([{ plan, tables: auth.tables },
    { plan: sibling('test_indexed', diffTables([tableNamed], [], 'test_indexed')), tables: [tableNamed] }]), new RegExp(`also creates index ${tokenTable}`));
  const numeric = { ...plan, namespace: '01' };
  assert.throws(() => assertSQLiteVerifiedSiblings([{ plan: numeric, tables: auth.tables }, { plan: sibling('1', []), tables: [] }]),
    /writes the same tracker row/);
  assert.throws(() => assertSQLiteVerifiedSiblings([{ plan: { ...plan, namespace: '1e999' }, tables: auth.tables }, { plan: sibling('2e999', []), tables: [] }]),
    /writes the same tracker row/);
  // A spelled-out Infinity is text to SQLite: one row with Infinity under NOCASE, a different row from 1e999 under NUMERIC.
  const keys = new DatabaseSync(':memory:');
  keys.exec('CREATE TABLE test_nocase (k TEXT COLLATE NOCASE PRIMARY KEY); CREATE TABLE test_numeric (k NUMERIC PRIMARY KEY)');
  keys.exec(`INSERT INTO test_nocase VALUES ('Infinity')`);
  assert.throws(() => keys.exec(`INSERT INTO test_nocase VALUES ('infinity')`), /UNIQUE/);
  keys.exec(`INSERT INTO test_numeric VALUES ('Infinity'), ('1e999')`);
  keys.close();
  assert.throws(() => assertSQLiteVerifiedSiblings([{ plan: { ...plan, namespace: 'Infinity' }, tables: auth.tables }, { plan: sibling('infinity', []), tables: [] }]),
    /writes the same tracker row/);
  assertSQLiteVerifiedSiblings([{ plan: { ...plan, namespace: 'Infinity' }, tables: auth.tables }, { plan: sibling('1e999', []), tables: [] }]);
  for (const [overlap, diagnostic] of [
    [sibling('test_alter', [{ tableName: tokenTable.toUpperCase(), action: 'alter', missingColumns: ['test_extra'] }]), /also changes/],
    [sibling('test_tracker', [{ tableName: tracker, action: 'create' }]), /also changes/],
    [sibling('test_child', [{ tableName: 'TEST_CHILD', action: 'alter', missingColumns: ['test_extra'] }]), /also changes TEST_CHILD/],
    [sibling(namespace.toUpperCase(), []), /writes the same tracker row/],
    [sibling(`${namespace}  `, []), /writes the same tracker row/],
    [sibling(tokenIndex, diffTables([{ ...other, modelName: tokenIndex }], [], tokenIndex).map((diff) => ({ ...diff, tableName: tokenIndex }))),
      /creates table test_token_lookup, which has the name of a planned index/],
  ]) {
    assert.throws(() => assertSQLiteVerifiedSiblings(batch(disjoint, plan, overlap)), diagnostic);
  }

  // The disjoint library's migration may run first; the verified upgrade still applies.
  const before = f.catalog();
  f.db.exec(generateDrizzleMigration(disjoint, [other], 'sqlite').content);
  assert.notEqual(f.catalog(), before);
  f.db.exec(migration.content);
  assert.equal(f.version(), 4);
  assertMarkerWrites(f);
});

// Acceptance 5: a shadowing attachment or a catalog change between generation and apply.
for (const [label, attachment, drift, repair] of [
  ['the main database gains a table that shadows the attached token table', 'data',
    () => `CREATE TABLE main."${tokenTable.toUpperCase()}" (id TEXT)`, () => `DROP TABLE main."${tokenTable.toUpperCase()}"`],
  ['the main database gains a table that shadows the attached tracker', 'data',
    () => `CREATE TABLE main.${tracker} (namespace TEXT, version INTEGER)`, () => `DROP TABLE main.${tracker}`],
  ['a TEMP view shadows the token table', undefined,
    () => `CREATE TEMP VIEW ${tokenTable} AS SELECT 1 AS id`, () => `DROP VIEW temp.${tokenTable}`],
  ['a view on the token table is created', undefined,
    () => `CREATE VIEW test_drift AS SELECT id FROM ${tokenTable}`, () => 'DROP VIEW test_drift'],
  ['the marker is added with an incompatible type', undefined,
    (f) => `ALTER TABLE ${f.target} ADD COLUMN "${markerColumn}" INTEGER`, (f) => `ALTER TABLE ${f.target} DROP COLUMN "${markerColumn}"`],
  ['an index with the planned name is created', undefined,
    () => `CREATE INDEX ${tokenIndex} ON parent (id)`, () => `DROP INDEX ${tokenIndex}`],
  ['a virtual table names the token table', undefined,
    (f) => { addVirtualTable(f, 'test_search', `fts4(content="${tokenTable}")`); return ''; }, (f) => { removeVirtualTable(f, 'test_search'); return ''; }],
  ['a TEMP trigger named like the migration guard writes the token table', undefined,
    () => `CREATE TEMP TRIGGER _superfunctions_authfn_v4_guard_test AFTER INSERT ON parent BEGIN UPDATE ${tokenTable} SET legacy_id = NULL; END`,
    () => 'DROP TRIGGER temp._superfunctions_authfn_v4_guard_test'],
  ['the tracker already records another version', undefined,
    (f) => `UPDATE "${f.schema}".${tracker} SET version = 2`, (f) => `UPDATE "${f.schema}".${tracker} SET version = 3`],
]) {
  for (const runner of ['prisma', 'drizzle', 'kysely']) {
    test(`5. ${runner}: rolls back with v3 intact when ${label}`, async (t) => {
      const f = plannerFixture(t, { attachment });
      const { migration } = await generate(f, runner);
      const driftSql = drift(f);
      if (driftSql) f.db.exec(driftSql);
      const before = catalogOf(f);
      const version = f.version();
      await assert.rejects((await runners[runner](t, f, migration)).up(), failedVerification);
      assert.equal(catalogOf(f), before);
      assert.equal(f.version(), version);
      const repairSql = repair(f);
      if (repairSql) f.db.exec(repairSql);
      assert.equal(f.version(), 3);
      assertConstraintsHold(f);
      // The unchanged migration applies once the catalog is back as generated.
      await (await runners[runner](t, f, migration)).up();
      assert.equal(f.version(), 4);
      assertMarkerWrites(f);
    });
  }
}

test('5. an unrelated virtual table whose name contains "using" and an affected name does not block the upgrade', async (t) => {
  const f = plannerFixture(t);
  addVirtualTable(f, `using_${tokenTable}_search`, 'fts5(body)');
  const { migration } = await generate(f, 'prisma');
  runScript(f, migration.content);
  assert.equal(f.version(), 4);
});

test('5. an attachment that is detached or reordered after generation rolls back with v3 intact', async (t) => {
  const f = plannerFixture(t, { attachment: 'data' });
  const { migration } = await generate(f, 'prisma');
  const file = f.db.prepare("SELECT file FROM pragma_database_list WHERE name = 'data'").get().file;
  f.db.exec("DETACH DATABASE data; ATTACH DATABASE ':memory:' AS test_first");
  f.db.prepare('ATTACH DATABASE ? AS data').run(file);
  assert.throws(() => runScript(f, migration.content), verificationFailed);
  assert.equal(f.version(), 3);
  assert.ok(!hasMarker(f));
  f.db.exec('DETACH DATABASE test_first; DETACH DATABASE data');
  f.db.prepare('ATTACH DATABASE ? AS data').run(file);
  f.db.exec(migration.content);
  assert.equal(f.version(), 4);
});

// Acceptance 6: tracker storage, and a runner that continues after an SQL error.
function trackerFixture(t, definition, value, timestamp) {
  const f = plannerFixture(t);
  f.db.exec(`DROP TABLE ${tracker}; CREATE TABLE ${tracker} (${definition}) STRICT;`);
  f.db.prepare(`INSERT INTO ${tracker} VALUES (?, 3${timestamp === undefined ? '' : ', ?'})`).run(...[namespace, value].slice(0, timestamp === undefined ? 1 : 2));
  return f;
}

for (const [label, definition, value, expected] of [
  ['STRICT INTEGER seconds', 'namespace TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at INTEGER NOT NULL', 1_700_000_000, (v) => typeof v === 'number' && v > 1_700_000_000 && v < 100_000_000_000],
  ['STRICT INTEGER milliseconds', 'namespace TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at INTEGER NOT NULL', 1_700_000_000_000, (v) => typeof v === 'number' && v > 1_700_000_000_000],
  ['TEXT ISO-8601', 'namespace TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT NOT NULL', '2026-01-01T00:00:00.000Z', (v) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && v > '2026-01-01T00:00:00.000Z'],
  ['TEXT SQLite timestamp', 'namespace TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT NOT NULL', '2026-01-01 00:00:00', (v) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v) && v > '2026-01-01 00:00:00'],
]) {
  test(`6. a tracker with a ${label} timestamp advances and keeps the timestamp's storage`, async (t) => {
    for (const runner of ['prisma', 'kysely', 'drizzle']) {
      const f = trackerFixture(t, definition, value, true);
      const { migration } = await generate(f, runner);
      await (await runners[runner](t, f, migration)).up();
      assert.equal(f.version(), 4);
      const stored = f.db.prepare(`SELECT updated_at AS v, typeof(updated_at) AS kind FROM ${tracker}`).get();
      assert.equal(stored.kind, typeof value === 'number' ? 'integer' : 'text');
      // Drizzle leaves the timestamp to the application, as its other migrations do.
      if (runner === 'drizzle') assert.equal(stored.v, value);
      else assert.ok(expected(stored.v), `${runner} wrote ${stored.v}`);
    }
  });
}

test('6. a tracker that stores the version as TEXT is refused before any output, with v3 intact', async (t) => {
  const f = plannerFixture(t);
  f.db.exec(`DROP TABLE ${tracker}; CREATE TABLE ${tracker} (namespace TEXT PRIMARY KEY, version TEXT NOT NULL);
    INSERT INTO ${tracker} VALUES ('${namespace}', 3);`);
  const before = f.catalog();
  const target = resolveSQLiteAuthFnTarget(f.db, drizzleAdapter(), auth, 3);
  await assert.rejects(target, /records an invalid version \(3\)/);
  assert.equal(f.catalog(), before);
  assert.equal(f.db.prepare(`SELECT version FROM ${tracker}`).get().version, '3');
});

for (const [label, drift] of [
  ['an incompatible marker added after generation', (f) => `ALTER TABLE ${f.target} ADD COLUMN "${markerColumn}" INTEGER`],
  ['a missing tracker', () => `ALTER TABLE ${tracker} RENAME TO test_tracker_moved`],
  ['a detached attachment', null],
]) {
  test(`6. a runner that continues after SQL errors cannot record v4 with ${label}`, async (t) => {
    for (const runner of ['prisma', 'drizzle']) {
      const f = plannerFixture(t, { attachment: drift ? undefined : 'data' });
      const { migration } = await generate(f, runner);
      const file = drift ? undefined : f.db.prepare("SELECT file FROM pragma_database_list WHERE name = 'data'").get().file;
      const original = f.catalog();
      if (drift) f.db.exec(drift(f));
      else f.db.exec('DETACH DATABASE data');
      const before = drift ? f.catalog() : undefined;
      const statements = runner === 'drizzle'
        ? migration.content.split('\n--> statement-breakpoint\n')
        : migration.content.split('\n').filter((line) => line && !line.startsWith('--'));
      const errors = [];
      for (const statement of statements) {
        try {
          f.db.exec(statement);
        } catch (error) {
          errors.push(error.message);
        }
      }
      assert.ok(errors.length > 0);
      // The last check rolls the whole file back, DDL included.
      if (drift) assert.equal(f.catalog(), before);
      else {
        f.db.prepare('ATTACH DATABASE ? AS data').run(file);
        assert.equal(f.catalog(), original);
      }
      if (label === 'a missing tracker') f.db.exec(`ALTER TABLE test_tracker_moved RENAME TO ${tracker}`);
      assert.equal(f.version(), 3);
      assert.equal(f.db.prepare(`SELECT count(*) AS n FROM temp.sqlite_schema`).get().n, 0);
    }
  });
}

test('7. a token table whose name holds a control character is refused before rendering', async (t) => {
  const f = plannerFixture(t);
  f.db.exec(`ALTER TABLE ${tokenTable} RENAME TO "test\ttokens"`);
  const adapter = drizzleAdapter();
  adapter.drizzle.schema.oauth_provider_tokens[Symbol.for('drizzle:Name')] = 'test\ttokens';
  await assert.rejects(generate(f, 'prisma', { adapter }), /contains a control character/);
  assert.equal(f.version(), 3);
});

// Acceptance 7: every refusal happens while planning, before any migration is rendered.
for (const [label, setup, diagnostic] of [
  ['a marker CHECK', (f) => f.db.exec(`ALTER TABLE ${f.target} ADD COLUMN "${markerColumn}" TEXT CHECK (length("${markerColumn}") < 10)`), /CHECK constraint or generated column/],
  ['a trigger on the token table', () => `CREATE TRIGGER test_trigger AFTER UPDATE ON ${tokenTable} BEGIN SELECT 1; END`, /trigger main\.test_trigger/],
  ['an occupied index name', () => `CREATE VIEW ${tokenIndex.toUpperCase()} AS SELECT 1`, /occupied by view/],
]) {
  test(`7. ${label} is refused before rendering, with the database unchanged`, async (t) => {
    const f = plannerFixture(t);
    const ddl = setup(f);
    if (typeof ddl === 'string') f.db.exec(ddl);
    const before = f.catalog();
    for (const runner of Object.keys(renderers)) {
      await assert.rejects(generate(f, runner), diagnostic);
    }
    assertV3Intact(f, before);
  });
}

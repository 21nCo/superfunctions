import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { register, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Kysely, SqliteDialect } from 'kysely';
import { alias, integer as pgInteger, pgSchema, text as pgText } from 'drizzle-orm/pg-core';
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { postgresMarkerFixture, tokenSchema, tokenTable } from './helpers/postgres-marker-fixture.mjs';

// The CLI sources import siblings with .js specifiers; load the TypeScript files instead.
register('data:text/javascript,' + encodeURIComponent(`
  const cliSource = ${JSON.stringify(new URL('../src/', import.meta.url).href)};
  export function resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(cliSource) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context);
    }
    return next(specifier, context);
  }
`), import.meta.url);
const { resolveSQLiteAuthFnTarget } = await import('../src/utils/authfn-v4-sqlite-target.ts');
const { introspectPostgresMigrationTables, introspectSQLite, resolvePostgresMigrationTarget, resolvePostgresVersionTracker } =
  await import('../src/utils/introspection.ts');
const { createMigrationPlan, diffTables } = await import('../src/utils/schema-diff.ts');
const { generateDrizzleMigration, generateKyselyMigration } = await import('../src/utils/generators.ts');

const namespace = 'tenant_auth';
const tracker = '_superfunctions_schema_versions';
const auth = { namespace, version: 4, tables: [tokenSchema] };
const drizzleToken = sqliteTable(tokenTable, { id: text('id').primaryKey(), marker: text('placement_retired_index_id') });
const drizzleTracker = sqliteTable(tracker, { namespace: text('namespace').primaryKey(), version: integer('version') });
const drizzle = (schema = { oauth_provider_tokens: drizzleToken }) =>
  ({ type: 'drizzle', drizzle: { dialect: 'sqlite', schema, schemaVersionsTable: drizzleTracker } });

/** A disposable SQLite database at AuthFn v3 (or empty), with the adapter's own version read. */
function fixture(t, { version = 3, table = tokenTable, trackerTable = tracker, trackerColumns = 'namespace TEXT PRIMARY KEY, version INTEGER', file } = {}) {
  const dir = file && mkdtempSync(join(tmpdir(), 'authfn-sqlite-target-'));
  const db = new DatabaseSync(dir ? join(dir, 'test.sqlite') : ':memory:');
  t.after(() => {
    db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  if (version > 0) {
    const [namespaceColumn, versionColumn] = trackerColumns.split(',').map((column) => column.trim().split(' ')[0]);
    db.exec(`CREATE TABLE "${trackerTable}" (${trackerColumns});
      INSERT INTO "${trackerTable}" ("${namespaceColumn}", "${versionColumn}") VALUES ('${namespace}', ${version});
      CREATE TABLE "${table}" (id TEXT NOT NULL PRIMARY KEY, grant_id TEXT, legacy_id TEXT);`);
  }
  const catalog = () => JSON.stringify(db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all());
  const read = (name = tracker, column = 'version') =>
    Number(db.prepare(`SELECT "${column}" AS version FROM "${name}"`).get()?.version ?? 0);
  return { db, catalog, read };
}

/** Resolution reads the target without changing the database; the planner and migration take it from here. */
async function assertResolved(db, adapter, read, catalog, expected) {
  const before = catalog();
  const target = await resolveSQLiteAuthFnTarget(db, adapter, auth, 3);
  assert.equal(target.version, 3);
  assert.deepEqual({ schema: target.token.schema, name: target.token.name, marker: target.token.marker }, expected);
  assert.equal(read(), 3);
  assert.equal(catalog(), before);
  return target;
}

test('1. Drizzle resolves the registry table and refuses without the registry key', async (t) => {
  const { db, read, catalog } = fixture(t, { table: 'OAuth Tokens' });
  const mapped = sqliteTable('OAuth Tokens', { id: text('id').primaryKey(), placementRetiredIndexId: text('retired_marker') });
  await assertResolved(db, drizzle({ oauth_provider_tokens: mapped }), read, catalog,
    { schema: 'main', name: 'OAuth Tokens', marker: 'retired_marker' });

  // The conventional table exists too, but must never stand in for the missing mapping.
  db.exec(`CREATE TABLE ${tokenTable} (id TEXT PRIMARY KEY)`);
  await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle({ users: mapped }), auth, 3),
    /missing physical mapping for oauth_provider_tokens: the Drizzle registry \(adapter\.drizzle\.schema\) has no oauth_provider_tokens key/);
  const withoutRegistry = { type: 'drizzle', drizzle: { dialect: 'sqlite', schemaVersionsTable: drizzleTracker } };
  await assert.rejects(resolveSQLiteAuthFnTarget(db, withoutRegistry, auth, 3),
    /missing physical mapping for oauth_provider_tokens: adapter\.drizzle\.schema is not configured/);
  await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle({ oauth_provider_tokens: mapped, tenant_oauth_provider_tokens: drizzleToken }), auth, 3),
    /competing runtime keys \(tenant_oauth_provider_tokens\)/);
  assert.equal(read(), 3);
});

test('2. Prisma @@map and @map resolve the physical token table, marker and tracker columns', async (t) => {
  const { db, read, catalog } = fixture(t, {
    table: 'oauth_tokens_physical', trackerTable: 'schema_versions_physical', trackerColumns: 'ns TEXT PRIMARY KEY, schema_version INTEGER',
  });
  const prisma = {
    $queryRawUnsafe: async (sql, ...params) => db.prepare(sql).all(...params),
    oAuthProviderToken: {},
    schemaVersion: {},
    _runtimeDataModel: { models: {
      OAuthProviderToken: { dbName: 'oauth_tokens_physical', fields: [{ name: 'id' }, { name: 'placementRetiredIndexId', dbName: 'retired_marker' }] },
      SchemaVersion: { dbName: 'schema_versions_physical', fields: [{ name: 'namespace', dbName: 'ns' }, { name: 'version', dbName: 'schema_version' }] },
    } },
  };
  const adapter = { type: 'prisma', prisma: { prisma, modelMap: { oauth_provider_tokens: 'oAuthProviderToken' }, schemaVersionsTable: 'schemaVersion' } };
  const target = await assertResolved(prisma, adapter, () => read('schema_versions_physical', 'schema_version'), catalog,
    { schema: 'main', name: 'oauth_tokens_physical', marker: 'retired_marker' });
  assert.deepEqual([target.tracker.name, target.tracker.namespace, target.tracker.version], ['schema_versions_physical', 'ns', 'schema_version']);
  const tables = await introspectSQLite(prisma);
  assert.deepEqual(tables.find(({ name }) => name === 'schema_versions_physical')?.columns.map(({ columnName }) => columnName),
    ['ns', 'schema_version']);

  // Prisma resolves the schemaVersion delegate to SchemaVersion before an exact schemaVersion model.
  const decoyFirst = { ...prisma, _runtimeDataModel: { models: {
    schemaVersion: { dbName: 'decoy_tracker', fields: [{ name: 'namespace' }, { name: 'version' }] }, ...prisma._runtimeDataModel.models } } };
  assert.equal((await resolveSQLiteAuthFnTarget(decoyFirst, { ...adapter, prisma: { ...adapter.prisma, prisma: decoyFirst } }, auth, 3)).tracker.name,
    'schema_versions_physical');

  await assert.rejects(resolveSQLiteAuthFnTarget(prisma, { ...adapter, prisma: { ...adapter.prisma, modelMap: {} } }, auth, 3),
    /missing physical mapping for oauth_provider_tokens: adapter\.prisma\.modelMap has no oauth_provider_tokens delegate/);
  const unmarked = { ...prisma, _runtimeDataModel: { models: { ...prisma._runtimeDataModel.models,
    OAuthProviderToken: { dbName: 'oauth_tokens_physical', fields: [{ name: 'id' }] } } } };
  await assert.rejects(resolveSQLiteAuthFnTarget(unmarked, { ...adapter, prisma: { ...adapter.prisma, prisma: unmarked } }, auth, 3),
    /Prisma model for oauth_provider_tokens has no retirement marker field/);
});

async function assertRegistrySelectsCreationSchema(schema, target, adapter) {
  const query = postgresMarkerFixture({ relation: { oid: null, creation_schema: 'public' } });
  const db = { async query(sql, params) {
    const result = await query(sql, params);
    if (sql.includes('AS target(name, position)')) {
      for (const row of result.rows) row.creation_schemas.push(schema);
    }
    return result;
  } };
  const resolution = await resolvePostgresMigrationTarget(db, [target.name], {
    verifyCandidates: false, requireBatchAnchor: true, anchors: [target.name], pendingTables: [target], adapter,
  });
  assert.equal(resolution.schema, schema);
}

test('PostgreSQL selects the same Prisma delegate and configured Drizzle registry key as SQLite', async () => {
  const db = { query: postgresMarkerFixture() };
  const schema = 'Tenant.OAuth';
  const fields = [{ name: 'namespace' }, { name: 'version' }];
  const prisma = { tracker: {}, _runtimeDataModel: { models: {
    tracker: { schema, dbName: 'test_decoy_tracker', fields },
    Tracker: { schema, dbName: tracker, fields },
  } } };
  const versionTracker = await resolvePostgresVersionTracker(db, { type: 'prisma', prisma: { prisma, schemaVersionsTable: 'tracker' } });
  assert.equal(versionTracker.table, tracker);

  const model = tokenSchema.modelName;
  const target = { name: tokenTable, model, namespace, token: true, declared: true };
  const adapter = { type: 'drizzle', drizzle: { dialect: 'postgres', namespace: { enabled: true, name: 'tenant' }, schema: {
    [model]: pgSchema('test_decoy').table(tokenTable, {}),
    [`tenant_${model}`]: pgSchema(schema).table(tokenTable, {}),
  } } };
  const resolution = await resolvePostgresMigrationTarget(db, [tokenTable], {
    verifyCandidates: false, requireBatchAnchor: false, anchors: [], pendingTables: [target], adapter,
  });
  const [token] = await introspectPostgresMigrationTables(db, resolution.schema, [target], adapter, [], resolution);
  assert.deepEqual([token.schema, token.name], [schema, tokenTable]);
  await assertRegistrySelectsCreationSchema(schema, target, adapter);
});

function postgresDrizzleFixture(target, mapping) {
  const schema = pgSchema('Tenant.OAuth');
  const db = { query: postgresMarkerFixture({ siblings: [{ schema: schema.schemaName, name: target.name }] }) };
  const adapter = { type: 'drizzle', drizzle: { dialect: 'postgres', ...mapping(schema) } };
  return { db, adapter, async introspect() {
    const resolution = await resolvePostgresMigrationTarget(db, [target.name], {
      verifyCandidates: false, requireBatchAnchor: false, anchors: [target.name], pendingTables: [target], adapter,
    });
    return introspectPostgresMigrationTables(db, resolution.schema, [target], adapter, [], resolution);
  } };
}

test('PostgreSQL refuses Drizzle aliases as application or tracker tables', async (t) => {
  const model = tokenSchema.modelName;
  const target = { name: tokenTable, model, namespace, token: true, declared: true };
  const { adapter, db, introspect } = postgresDrizzleFixture(target, (schema) => ({
    namespace: { enabled: true, name: 'tenant' },
    schema: { [`tenant_${model}`]: alias(schema.table('test_tokens', {}), tokenTable) },
    schemaVersionsTable: alias(schema.table(tracker, { namespace: pgText('namespace'), version: pgInteger('version') }), 'test_tracker_alias'),
  }));
  await t.test('application table', async () => {
    await assert.rejects(introspect(), /expected an unaliased table/);
  });
  await t.test('version tracker', async () => {
    await assert.rejects(resolvePostgresVersionTracker(db, adapter), /expected an unaliased table/);
  });
});

test('PostgreSQL ignores an aliased Drizzle tracker when the tracker is optional', async () => {
  const definition = alias(pgSchema('test_app').table(tracker, { namespace: pgText('namespace'), version: pgInteger('version') }), 'test_tracker_alias');
  const db = { query: async () => ({ rows: [] }) };
  const adapter = { type: 'drizzle', drizzle: { dialect: 'postgres', schemaVersionsTable: definition } };
  assert.equal(await resolvePostgresVersionTracker(db, adapter, false), undefined);
  await assert.rejects(resolvePostgresVersionTracker(db, adapter), /expected an unaliased table/);
});

test('PostgreSQL finds the tracker behind an alias with its own name when the tracker is optional', async () => {
  const schemaVersionsTable = alias(pgSchema('Tenant.OAuth').table(tracker, { namespace: pgText('namespace'), version: pgInteger('version') }), tracker);
  const adapter = { type: 'drizzle', drizzle: { dialect: 'postgres', schemaVersionsTable } };
  assert.equal((await resolvePostgresVersionTracker({ query: postgresMarkerFixture() }, adapter, false))?.table, tracker);
});

test('PostgreSQL resolves the underlying tracker rather than a different optional alias name', async () => {
  const schemaVersionsTable = alias(pgSchema('Tenant.OAuth').table(tracker, { namespace: pgText('namespace'), version: pgInteger('version') }), 'test_other_tracker');
  const adapter = { type: 'drizzle', drizzle: { schemaVersionsTable } };
  const db = { query: postgresMarkerFixture() };
  assert.equal((await resolvePostgresVersionTracker(db, adapter, false))?.table, tracker);
});

test('PostgreSQL refuses a registry without the runtime key when another key could hold the model', async () => {
  const target = { name: 'test_sibling_items', model: 'items', namespace: 'test_sibling' };
  for (const [settings, key] of [[{ enabled: true, name: 'tenant' }, 'tenant_items'], [{ enabled: false }, 'items']]) {
    const { introspect } = postgresDrizzleFixture(target, () => ({
      namespace: settings, schema: { default_items: pgSchema('test_other').table(target.name, {}) },
    }));
    await assert.rejects(introspect(),
      new RegExp(`expected the runtime key ${key}, candidate keys: default_items \\(test_other\\.test_sibling_items\\)`));
  }
});

test('PostgreSQL refuses a bare-model key in another schema when the namespaced runtime key is missing', async () => {
  const target = { name: 'test_sibling_items', model: 'items', namespace: 'test_sibling' };
  const { introspect } = postgresDrizzleFixture(target, () => ({
    namespace: { enabled: true, name: 'tenant' },
    schema: { items: pgSchema('test_other').table('other_items', {}) },
  }));
  await assert.rejects(introspect(), /expected the runtime key tenant_items, candidate keys: items \(test_other\.other_items\)/);
});

test('PostgreSQL resolves an application model through the registry even if it has the tracker model name', async () => {
  const target = { name: 'test_app_versions', model: tracker, namespace: 'test_sibling' };
  const { adapter, db, introspect } = postgresDrizzleFixture(target, (schema) => ({
    namespace: { enabled: true, name: 'tenant' },
    schema: { [`tenant_${target.model}`]: schema.table(target.name, {}) },
    schemaVersionsTable: schema.table(tracker, { namespace: pgText('namespace'), version: pgInteger('version') }),
  }));
  const tables = await introspect();
  assert.ok(tables.some(({ name }) => name === target.name));
  assert.equal((await resolvePostgresVersionTracker(db, adapter)).table, tracker);
  await assertRegistrySelectsCreationSchema('Tenant.OAuth', target, adapter);
});

test('SQLite checks the application registry when a model has the tracker model name', async (t) => {
  const { db } = fixture(t, { version: 0 });
  db.exec('CREATE TABLE test_app_versions (id TEXT PRIMARY KEY)');
  const adapter = drizzle({ [tracker]: sqliteTable('test_app_versions', { id: text('id').primaryKey() }) });
  const library = { ...auth, tables: [{ modelName: tracker }] };
  await assert.rejects(resolveSQLiteAuthFnTarget(db, adapter, library, 0), /main\.test_app_versions already exists/);
});

test('3. resolution uses the persistent table and refuses a TEMP shadow of the token table or tracker', async (t) => {
  const { db, read, catalog } = fixture(t, { file: true });
  const dir = mkdtempSync(join(tmpdir(), 'authfn-sqlite-attached-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  db.prepare('ATTACH DATABASE ? AS "test attached"').run(join(dir, 'attached.sqlite'));
  db.exec(`CREATE TABLE "test attached"."${tokenTable}" (id TEXT PRIMARY KEY)`);
  await assertResolved(db, drizzle(), read, catalog, { schema: 'main', name: tokenTable, marker: 'placement_retired_index_id' });

  for (const [setup, shadow] of [
    [`CREATE TEMP TABLE "${tokenTable.toUpperCase()}" (id TEXT)`, `TEMP table temp\\.${tokenTable.toUpperCase()} shadows the token table`],
    [`CREATE TEMP VIEW ${tracker} AS SELECT '${namespace}' AS namespace, 3 AS version`, `TEMP view temp\\.${tracker} shadows the schema version tracker`],
  ]) {
    db.exec(setup);
    await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle(), auth, 3), new RegExp(shadow));
    db.exec(setup.startsWith('CREATE TEMP TABLE') ? `DROP TABLE temp."${tokenTable.toUpperCase()}"` : `DROP VIEW temp.${tracker}`);
  }

  db.exec(`DROP TABLE main.${tokenTable}; CREATE VIEW main.${tokenTable} AS SELECT 'test-id' AS id`);
  await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle(), auth, 3), new RegExp(`main\\.${tokenTable} is a view, not an ordinary table`));
  assert.equal(read(), 3);
});

test('4. a v3 tracker row the adapter does not see is reported as v3 and refused', async (t) => {
  const { db, read, catalog } = fixture(t);
  const before = catalog();
  for (const adapter of [drizzle(), { type: 'drizzle', drizzle: { dialect: 'sqlite', schema: { oauth_provider_tokens: drizzleToken } } }]) {
    await assert.rejects(resolveSQLiteAuthFnTarget(db, adapter, auth, 0),
      /tracker main\._superfunctions_schema_versions records v3, but the adapter reads v0/);
  }
  assert.equal(read(), 3);
  assert.equal(catalog(), before);
});

test('5. a genuine fresh install still generates the fresh-install migration', async (t) => {
  const { db, read } = fixture(t, { version: 0 });
  const target = await resolveSQLiteAuthFnTarget(db, drizzle(), auth, 0);
  assert.deepEqual([target.version, target.token], [0, undefined]);

  // The command plans version 0 exactly as before: create every table and record the target version.
  const plan = createMigrationPlan(namespace, target.version, auth.version, diffTables(auth.tables, [], namespace));
  const migration = generateDrizzleMigration(plan, auth.tables, 'sqlite');
  assert.match(migration.content, new RegExp(`CREATE TABLE IF NOT EXISTS "?${tokenTable}"?`));
  db.exec(`CREATE TABLE ${tracker} (namespace TEXT PRIMARY KEY, version INTEGER, updated_at TEXT)`);
  db.exec(migration.content);
  assert.equal(read(), 4);
});

test('6. a cleanly resolved v3 database resolves with v3 intact', async (t) => {
  const { db, read, catalog } = fixture(t);
  await assertResolved(db, drizzle(), read, catalog, { schema: 'main', name: tokenTable, marker: 'placement_retired_index_id' });
  const current = await resolveSQLiteAuthFnTarget(db, drizzle(), { ...auth, version: 3 }, 3);
  assert.equal(current.version, 3);
});

test('the catalog read cannot be shadowed by a table named like a pragma function', async (t) => {
  const { db, read } = fixture(t);
  db.exec('CREATE TABLE pragma_table_list (schema TEXT, name TEXT, type TEXT); CREATE TABLE pragma_database_list (seq INTEGER, name TEXT, file TEXT)');
  await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle(), auth, 0), /records v3, but the adapter reads v0/);
  assert.equal(read(), 3);
});

test('the tracker must declare its mapped columns and hold a valid version', async (t) => {
  const { db } = fixture(t);
  const rowidTracker = sqliteTable(tracker, { namespace: text('namespace').primaryKey(), version: integer('rowid') });
  await assert.rejects(resolveSQLiteAuthFnTarget(db, { ...drizzle(), drizzle: { ...drizzle().drizzle, schemaVersionsTable: rowidTracker } }, auth, 3),
    /has no declared column rowid/);
  db.exec(`UPDATE ${tracker} SET version = NULL`);
  await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle(), auth, 0), /records an invalid version \(null\)/);
  db.exec(`UPDATE ${tracker} SET version = X'34'`);
  await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle(), { ...auth, version: 5 }, 4), /records an invalid version/);
});

test('the tracker rejects whole numbers stored as REAL without changing the database', async (t) => {
  const { db, read, catalog } = fixture(t, { trackerColumns: 'namespace TEXT PRIMARY KEY, version REAL' });
  for (const version of [3, 4]) {
    db.prepare(`UPDATE ${tracker} SET version = ? WHERE namespace = ?`).run(version, namespace);
    const before = catalog();
    assert.equal(db.prepare(`SELECT typeof(version) AS type FROM ${tracker}`).get().type, 'real');
    await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle(), auth, version),
      new RegExp(`records an invalid version \\(${version}\\) with SQLite storage class real`));
    assert.equal(read(), version);
    assert.equal(catalog(), before);
  }
});

test('Drizzle names with a double quote or NUL are refused before catalog reads', async (t) => {
  const { db } = fixture(t);
  for (const name of ['test"identifier', 'test\0identifier']) {
    const token = (tableName = tokenTable, marker = 'placement_retired_index_id') =>
      sqliteTable(tableName, { id: text('id').primaryKey(), placementRetiredIndexId: text(marker) });
    const versions = (tableName = tracker, key = 'namespace', version = 'version') =>
      sqliteTable(tableName, { namespace: text(key).primaryKey(), version: integer(version) });
    for (const [label, tokenDefinition, trackerDefinition] of [
      ['token table', token(name), drizzleTracker],
      ['retirement marker column', token(undefined, name), drizzleTracker],
      ['schema version tracker table', drizzleToken, versions(name)],
      ['tracker namespace column', drizzleToken, versions(undefined, name)],
      ['tracker version column', drizzleToken, versions(undefined, undefined, name)],
    ]) {
      let queries = 0;
      const connection = { prepare(sql) { queries++; return db.prepare(sql); } };
      const adapter = drizzle({ oauth_provider_tokens: tokenDefinition });
      adapter.drizzle.schemaVersionsTable = trackerDefinition;
      await assert.rejects(resolveSQLiteAuthFnTarget(connection, adapter, auth, 3), (error) => {
        assert.ok(error.message.includes(`the Drizzle ${label} ${JSON.stringify(name)} contains a double quote or NUL`), error.message);
        return true;
      });
      assert.equal(queries, 0);
    }
  }
});

test('a Drizzle marker column must not depend on runtime casing', async (t) => {
  const { db } = fixture(t);
  const inferred = sqliteTable(tokenTable, { id: text('id').primaryKey(), placementRetiredIndexId: text() });
  await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle({ oauth_provider_tokens: inferred }), auth, 3),
    /column placementRetiredIndexId of oauth_provider_tokens infers its name from the key/);
});

test('Kysely references resolve as Kysely parses them, and the token needs a mapping', async (t) => {
  const { db } = fixture(t, { version: 4, trackerTable: ' spaced tracker ' });
  const kysely = (schemaVersionsTable) => ({ type: 'kysely', kysely: { dialect: 'sqlite', schemaVersionsTable } });
  const later = { ...auth, version: 5 };
  // Kysely keeps an unqualified name as written and trims the parts of a qualified or aliased one.
  assert.equal((await resolveSQLiteAuthFnTarget(db, kysely(' spaced tracker '), later, 4)).tracker.name, ' spaced tracker ');
  db.exec('ALTER TABLE " spaced tracker " RENAME TO "spaced tracker"');
  const qualified = await resolveSQLiteAuthFnTarget(db, kysely(' main . spaced tracker  as sv'), later, 4);
  assert.deepEqual([qualified.version, qualified.tracker.schema, qualified.tracker.name], [4, 'main', 'spaced tracker']);
  db.exec('ALTER TABLE "spaced tracker" RENAME TO " spaced tracker "');
  // A qualified reference is not shadowed by TEMP; an unqualified one is.
  db.exec('CREATE TEMP TABLE " spaced tracker " (namespace TEXT, version INTEGER)');
  db.exec('CREATE TABLE "qualified tracker" (namespace TEXT PRIMARY KEY, version INTEGER); INSERT INTO "qualified tracker" SELECT * FROM main." spaced tracker "');
  db.exec('CREATE TEMP TABLE "qualified tracker" (namespace TEXT, version INTEGER)');
  assert.equal((await resolveSQLiteAuthFnTarget(db, kysely('main.qualified tracker'), later, 4)).tracker.schema, 'main');
  await assert.rejects(resolveSQLiteAuthFnTarget(db, kysely(' spaced tracker '), later, 4), /TEMP table temp\. spaced tracker  shadows/);

  await assert.rejects(resolveSQLiteAuthFnTarget(db, kysely(`missing.${tracker}`), later, 0),
    new RegExp(`tracker missing\\.${tracker} is in database missing, which is not attached`));

  const v3 = fixture(t);
  await assert.rejects(resolveSQLiteAuthFnTarget(v3.db, kysely(tracker), auth, 3),
    /missing physical mapping for oauth_provider_tokens: the Kysely CLI config has no model-to-table mapping/);
});

test('a Kysely tracker with an empty qualifier is resolved only in that persistent attachment', async (t) => {
  const { db, read } = fixture(t, { version: 5 });
  const adapter = { type: 'kysely', kysely: { dialect: 'sqlite', schemaVersionsTable: `.${tracker}` } };
  await assert.rejects(resolveSQLiteAuthFnTarget(db, adapter, auth, 0), /database , which is not attached/);

  db.exec(`ATTACH DATABASE ':memory:' AS ""; CREATE TABLE "".${tracker} (namespace TEXT, version INTEGER)`);
  await assert.rejects(resolveSQLiteAuthFnTarget(db, adapter, auth, 0), /not in a persistent database/);
  db.exec('DETACH DATABASE ""');

  const dir = mkdtempSync(join(tmpdir(), 'authfn-sqlite-empty-qualifier-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  db.prepare('ATTACH DATABASE ? AS ""').run(join(dir, 'attached.sqlite'));
  const absent = await resolveSQLiteAuthFnTarget(db, adapter, auth, 0);
  assert.deepEqual([absent.version, absent.tracker.schema, absent.tracker.exists], [0, '', false]);
  db.exec(`CREATE TABLE "".${tracker} (namespace TEXT PRIMARY KEY, version INTEGER);
    INSERT INTO "".${tracker} VALUES ('${namespace}', 4)`);
  const target = await resolveSQLiteAuthFnTarget(db, adapter, auth, 4);
  assert.deepEqual([target.version, target.tracker.schema, target.tracker.exists], [4, '', true]);
  assert.equal(read(), 5);
});

test('a database already at v4 is not resolved for the marker upgrade', async (t) => {
  const { db } = fixture(t, { version: 4 });
  const target = await resolveSQLiteAuthFnTarget(db, { type: 'drizzle', drizzle: { dialect: 'sqlite', schemaVersionsTable: drizzleTracker } },
    { ...auth, version: 5 }, 4);
  assert.deepEqual([target.version, target.token], [4, undefined]);
});

test('a fresh install reverted by its generated Kysely down step plans a fresh install again', async (t) => {
  const { db, read } = fixture(t, { version: 0 });
  db.exec(`CREATE TABLE ${tracker} (namespace TEXT PRIMARY KEY, version INTEGER, updated_at TEXT)`);
  const adapter = { type: 'kysely', kysely: { dialect: 'sqlite', schemaVersionsTable: tracker } };
  const freshPlan = async () => {
    const target = await resolveSQLiteAuthFnTarget(db, adapter, auth, read());
    assert.equal(target.version, 0);
    return createMigrationPlan(namespace, target.version, auth.version, diffTables(auth.tables, [], namespace));
  };
  const { content } = generateKyselyMigration(await freshPlan(), auth.tables, 'sqlite');
  const source = stripTypeScriptTypes(content.replace("'kysely'", JSON.stringify(import.meta.resolve('kysely'))));
  const migration = await import('data:text/javascript,' + encodeURIComponent(source));
  const database = {
    // Kysely's driver passes a parameter array; node:sqlite takes positional values and no Date.
    prepare: (sql) => {
      const statement = db.prepare(sql);
      const values = (params) => params.map((value) => value instanceof Date ? value.toISOString() : value);
      return { reader: /^\s*(select|with)\b/i.test(sql), all: (params) => statement.all(...values(params)), run: (params) => statement.run(...values(params)) };
    },
    close: () => {},
  };
  const kysely = new Kysely({ dialect: new SqliteDialect({ database }) });
  t.after(() => kysely.destroy());
  await kysely.transaction().execute(migration.up);
  assert.equal(read(), 4);
  await kysely.transaction().execute(migration.down);
  assert.deepEqual(db.prepare(`SELECT version FROM ${tracker}`).all().map(({ version }) => version), [0]);
  const replan = generateKyselyMigration(await freshPlan(), auth.tables, 'sqlite');
  assert.equal(replan.content.replace(/\d{8,}/g, ''), content.replace(/\d{8,}/g, ''));

  db.exec(`UPDATE ${tracker} SET version = -1`);
  await assert.rejects(resolveSQLiteAuthFnTarget(db, adapter, auth, -1), /records an invalid version \(-1\)/);
});

const freshModels = ['users', 'sessions', 'api_keys', 'oauth_provider_tokens'];
const freshAuth = (name) => ({ namespace: name, version: 4, tables: freshModels.map((modelName) => ({ modelName })) });
const idTable = (name) => sqliteTable(name, { id: text('id').primaryKey() });
/** A registry holding one table per key, each with the key as its table name. */
const registryOf = (...keys) => Object.fromEntries(keys.map((key) => [key, idTable(key)]));
const freshDrizzle = (schema, settings) => ({ type: 'drizzle', drizzle: { ...drizzle(schema).drizzle, namespace: settings } });
const createTables = (db, ...names) => names.forEach((name) => db.exec(`CREATE TABLE "${name}" (id TEXT PRIMARY KEY)`));

async function assertFresh(db, adapter, name) {
  const target = await resolveSQLiteAuthFnTarget(db, adapter, freshAuth(name), 0);
  assert.deepEqual([target.version, target.token], [0, undefined]);
}
const assertInstalled = (db, adapter, name, model, table) =>
  assert.rejects(resolveSQLiteAuthFnTarget(db, adapter, freshAuth(name), 0), (error) => {
    assert.ok(error.message.startsWith(
      `Cannot plan a fresh SQLite AuthFn install for ${name}: the ${model} table main.${table} already exists`), error.message);
    return true;
  });

test('fresh install 1. only the exact configured key is evidence, for every model', async (t) => {
  const settings = { enabled: true, name: 'authfn' };
  const schema = registryOf(...freshModels.flatMap((model) => [`admin_authfn_${model}`, `authfn_${model}`]));
  for (const model of freshModels) {
    const { db } = fixture(t, { version: 0 });
    createTables(db, `admin_authfn_${model}`);
    await assertFresh(db, freshDrizzle(schema, settings), 'authfn');
    createTables(db, `authfn_${model}`);
    await assertInstalled(db, freshDrizzle(schema, settings), 'authfn', model, `authfn_${model}`);
  }
});

test('fresh install 2. another tenant key is evidence only under its configured prefix', async (t) => {
  const { db } = fixture(t, { version: 0 });
  createTables(db, 'other_tenant_auth_users');
  const schema = registryOf('other_tenant_auth_users', 'tenant_auth_users');
  const settings = { enabled: true, name: namespace };
  await assertFresh(db, freshDrizzle(schema, settings), namespace);
  await assertFresh(db, freshDrizzle(schema, { ...settings, prefix: 'another' }), namespace);
  await assertInstalled(db, freshDrizzle(schema, { ...settings, prefix: 'other' }), namespace, 'users', 'other_tenant_auth_users');
});

test('fresh install 3. with namespacing disabled or omitted, plain keys over legacy tables are evidence', async (t) => {
  for (const [model, table] of [['users', 'legacy_users'], ['sessions', 'legacy_sessions']]) {
    const { db } = fixture(t, { version: 0 });
    createTables(db, table);
    const schema = { ...registryOf('tenant_auth_users', 'tenant_auth_sessions'), users: idTable('legacy_users'), sessions: idTable('legacy_sessions') };
    for (const settings of [{ enabled: false, prefix: 'other', name: namespace }, undefined]) {
      await assertInstalled(db, freshDrizzle(schema, settings), namespace, model, table);
      // The runtime also reads a key the registry inherits.
      await assertInstalled(db, freshDrizzle(Object.create(schema), settings), namespace, model, table);
    }
  }
});

test('fresh install 4. Prisma delegates resolve uppercase-initial model first, in main', async (t) => {
  const { db } = fixture(t, { version: 0 });
  const fields = [{ name: 'id' }];
  const prismaAdapter = (models) => ({ type: 'prisma', prisma: { modelMap: { users: 'authUser' },
    prisma: { $queryRawUnsafe: async (sql, ...params) => db.prepare(sql).all(...params), authUser: {}, _runtimeDataModel: { models } } } });
  const both = prismaAdapter({ authUser: { dbName: 'exact_users', fields }, AuthUser: { dbName: 'mapped_users', fields } });
  const exact = prismaAdapter({ authUser: { dbName: 'exact_users', fields } });
  const run = (adapter, assertion, ...args) => assertion(adapter.prisma.prisma, adapter, namespace, ...args);
  createTables(db, 'exact_users', 'users');
  db.exec("ATTACH DATABASE ':memory:' AS other; CREATE TABLE other.mapped_users (id TEXT); CREATE TEMP TABLE mapped_users (id TEXT)");
  await run(both, assertFresh);
  // A client generated before the AuthFn models were added has no delegate, so no table to use.
  await run({ ...both, prisma: { ...both.prisma, modelMap: { users: 'missingDelegate' } } }, assertFresh);
  await run(exact, assertInstalled, 'users', 'exact_users');
  db.exec('CREATE TABLE main.mapped_users (id TEXT PRIMARY KEY)');
  await run(both, assertInstalled, 'users', 'mapped_users');
});

test('fresh install 5. app-owned plain tables the settings do not map are not evidence', async (t) => {
  const { db } = fixture(t, { version: 0 });
  createTables(db, 'users', 'api_keys');
  await assertFresh(db, freshDrizzle(registryOf('users', 'api_keys', 'default_users'), { enabled: true }), namespace);
  await assertFresh(db, freshDrizzle({ ...registryOf('tenant_auth_users'), users: null }), namespace);
});

test('fresh install 6. the resolved keys match the runtime Drizzle adapter', async (t) => {
  for (const settings of [undefined, { enabled: false, prefix: 'acme' }, { enabled: true }, { enabled: true, prefix: 'acme', separator: '__' }, { enabled: true, separator: '' }]) {
    const { db } = fixture(t, { version: 0 });
    // The production adapter names the key it looked up when the registry does not hold it.
    const runtime = drizzleAdapter({ dialect: 'sqlite', namespace: settings, db: { _: { fullSchema: { none: {} } } } });
    const failure = await runtime.findOne({ model: 'users', where: [] }).then(() => undefined, (error) => error);
    const key = /resolved to "([^"]+)"/.exec(failure?.message)?.[1];
    assert.ok(key, String(failure));
    createTables(db, key);
    await assertInstalled(db, freshDrizzle(registryOf(key), settings), namespace, 'users', key);
  }
});

test('an upgrade reads the token table from the configured namespace key', async (t) => {
  const { db, read, catalog } = fixture(t);
  const settings = { enabled: true, name: namespace };
  const schema = { [tokenTable]: drizzleToken, [`other_${tokenTable}`]: idTable('other_tokens') };
  await assertResolved(db, freshDrizzle(schema, settings), read, catalog, { schema: 'main', name: tokenTable, marker: 'placement_retired_index_id' });
  await assert.rejects(resolveSQLiteAuthFnTarget(db, freshDrizzle({ oauth_provider_tokens: drizzleToken }, settings), auth, 3),
    new RegExp(`has no ${tokenTable} key`));
});

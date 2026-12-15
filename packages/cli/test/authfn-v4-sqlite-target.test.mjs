import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { tokenSchema, tokenTable } from './helpers/postgres-marker-fixture.mjs';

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
const { refuseSQLiteAuthFnUpgrade, resolveSQLiteAuthFnTarget } = await import('../src/utils/authfn-v4-sqlite-target.ts');
const { createMigrationPlan, diffTables } = await import('../src/utils/schema-diff.ts');
const { generateDrizzleMigration } = await import('../src/utils/generators.ts');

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

async function assertRefusedAtBoundary(db, adapter, read, catalog, expected) {
  const before = catalog();
  const target = await resolveSQLiteAuthFnTarget(db, adapter, auth, 3);
  assert.equal(target.version, 3);
  assert.deepEqual({ schema: target.token.schema, name: target.token.name, marker: target.token.marker }, expected);
  assert.throws(() => refuseSQLiteAuthFnUpgrade(target, auth.version),
    /verified SQLite AuthFn upgrade of tenant_auth from v3 to v4 is not yet available.*no migration was generated/);
  assert.equal(read(), 3);
  assert.equal(catalog(), before);
  return target;
}

test('1. Drizzle resolves the registry table and refuses without the registry key', async (t) => {
  const { db, read, catalog } = fixture(t, { table: 'OAuth Tokens' });
  const mapped = sqliteTable('OAuth Tokens', { id: text('id').primaryKey(), placementRetiredIndexId: text('retired_marker') });
  await assertRefusedAtBoundary(db, drizzle({ oauth_provider_tokens: mapped }), read, catalog,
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
  const target = await assertRefusedAtBoundary(prisma, adapter, () => read('schema_versions_physical', 'schema_version'), catalog,
    { schema: 'main', name: 'oauth_tokens_physical', marker: 'retired_marker' });
  assert.deepEqual([target.tracker.name, target.tracker.namespace, target.tracker.version], ['schema_versions_physical', 'ns', 'schema_version']);

  await assert.rejects(resolveSQLiteAuthFnTarget(prisma, { ...adapter, prisma: { ...adapter.prisma, modelMap: {} } }, auth, 3),
    /missing physical mapping for oauth_provider_tokens: adapter\.prisma\.modelMap has no oauth_provider_tokens delegate/);
  const unmarked = { ...prisma, _runtimeDataModel: { models: { ...prisma._runtimeDataModel.models,
    OAuthProviderToken: { dbName: 'oauth_tokens_physical', fields: [{ name: 'id' }] } } } };
  await assert.rejects(resolveSQLiteAuthFnTarget(unmarked, { ...adapter, prisma: { ...adapter.prisma, prisma: unmarked } }, auth, 3),
    /Prisma model for oauth_provider_tokens has no retirement marker field/);
});

test('3. resolution uses the persistent table and refuses a TEMP shadow of the token table or tracker', async (t) => {
  const { db, read, catalog } = fixture(t, { file: true });
  const dir = mkdtempSync(join(tmpdir(), 'authfn-sqlite-attached-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  db.prepare('ATTACH DATABASE ? AS "test attached"').run(join(dir, 'attached.sqlite'));
  db.exec(`CREATE TABLE "test attached"."${tokenTable}" (id TEXT PRIMARY KEY)`);
  await assertRefusedAtBoundary(db, drizzle(), read, catalog, { schema: 'main', name: tokenTable, marker: 'placement_retired_index_id' });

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

  // An AuthFn table without a tracker row is not a fresh install.
  const orphan = fixture(t, { version: 0 });
  orphan.db.exec(`CREATE TABLE ${tokenTable} (id TEXT PRIMARY KEY)`);
  await assert.rejects(resolveSQLiteAuthFnTarget(orphan.db, drizzle(), auth, 0),
    new RegExp(`has no row for the namespace, but AuthFn table ${tokenTable} exists`));
});

test('6. a cleanly resolved v3 database is refused at the boundary with v3 intact', async (t) => {
  const { db, read, catalog } = fixture(t);
  await assertRefusedAtBoundary(db, drizzle(), read, catalog, { schema: 'main', name: tokenTable, marker: 'placement_retired_index_id' });
  const current = await resolveSQLiteAuthFnTarget(db, drizzle(), { ...auth, version: 3 }, 3);
  assert.equal(current.version, 3);
});

test('a fresh install counts only tables the runtime adapter would use for this AuthFn namespace', async (t) => {
  const { db } = fixture(t, { version: 0 });
  db.exec('CREATE TABLE users (id TEXT PRIMARY KEY); CREATE TABLE other_users (id TEXT PRIMARY KEY)');
  const library = { ...auth, tables: [{ modelName: 'users' }, { modelName: 'password_credentials' }, tokenSchema] };
  const table = (name) => sqliteTable(name, { id: text('id').primaryKey() });
  // An app's own plain keys beside AuthFn's namespaced keys, another library's keys and keys for missing tables are not an install.
  db.exec('CREATE TABLE api_keys (id TEXT PRIMARY KEY)');
  const withApiKeys = { ...library, tables: [...library.tables, { modelName: 'api_keys' }] };
  for (const schema of [
    { users: table('users'), api_keys: table('api_keys'), [`${namespace}_users`]: table('auth_people'), [`${namespace}_api_keys`]: table('auth_keys') },
    { tenant_billing_users: table('other_users') },
    { [`${namespace}_users`]: table('auth_people'), [`${namespace}_oauth_provider_tokens`]: table('auth_tokens') },
  ]) {
    assert.equal((await resolveSQLiteAuthFnTarget(db, drizzle(schema), withApiKeys, 0)).version, 0);
  }

  // The keys the runtime would use show an install: namespaced keys (any separator or prefix), else the plain key.
  db.exec('CREATE TABLE auth_people (id TEXT PRIMARY KEY); CREATE TABLE auth_pw (id TEXT PRIMARY KEY)');
  for (const key of [`${namespace}_users`, `prod__${namespace}__users`, 'default_users', 'users']) {
    await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle({ [key]: table('auth_people') }), library, 0),
      /has no row for the namespace, but AuthFn table auth_people exists/);
  }
  await assert.rejects(resolveSQLiteAuthFnTarget(db, drizzle({ password_credentials: table('auth_pw') }), library, 0),
    /AuthFn table auth_pw exists/);
  // Every Prisma delegate is the runtime's own mapping, users included.
  const prisma = {
    $queryRawUnsafe: async (sql, ...params) => db.prepare(sql).all(...params),
    authUser: {},
    _runtimeDataModel: { models: { AuthUser: { dbName: 'auth_people', fields: [{ name: 'id' }] } } },
  };
  await assert.rejects(resolveSQLiteAuthFnTarget(prisma, { type: 'prisma', prisma: { prisma, modelMap: { users: 'authUser' } } }, library, 0),
    /AuthFn table auth_people exists/);
  // Prisma reads only main, so a same-named table in an attached database is not an install.
  const dir = mkdtempSync(join(tmpdir(), 'authfn-sqlite-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  db.exec('DROP TABLE auth_people');
  db.prepare('ATTACH DATABASE ? AS audit').run(join(dir, 'audit.sqlite'));
  db.exec(`CREATE TABLE audit.${namespace}_users (id TEXT PRIMARY KEY); CREATE TABLE audit.auth_people (id TEXT PRIMARY KEY)`);
  assert.equal((await resolveSQLiteAuthFnTarget(prisma, { type: 'prisma', prisma: { prisma, modelMap: { users: 'authUser' } } }, library, 0)).version, 0);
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

  const v3 = fixture(t);
  await assert.rejects(resolveSQLiteAuthFnTarget(v3.db, kysely(tracker), auth, 3),
    /missing physical mapping for oauth_provider_tokens: the Kysely CLI config has no model-to-table mapping/);
});

test('a database already at v4 is not resolved for the marker upgrade', async (t) => {
  const { db } = fixture(t, { version: 4 });
  const target = await resolveSQLiteAuthFnTarget(db, { type: 'drizzle', drizzle: { dialect: 'sqlite', schemaVersionsTable: drizzleTracker } },
    { ...auth, version: 5 }, 4);
  assert.deepEqual([target.version, target.token], [4, undefined]);
});

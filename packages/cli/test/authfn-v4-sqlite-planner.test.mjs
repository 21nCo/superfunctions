import assert from 'node:assert/strict';
import test from 'node:test';
import { markerColumn, tokenIndex, tokenSchema, tokenTable } from './helpers/postgres-marker-fixture.mjs';
import {
  addVirtualTable, assertForwardAndInverse, assertRefused, auth, drizzleAdapter, indexId, plannerFixture, removeVirtualTable, tracker,
} from './helpers/sqlite-planner-fixture.mjs';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** The library with a changed token schema. */
const withToken = ({ fields = {}, indexes = tokenSchema.indexes }) =>
  ({ ...auth, tables: [{ ...tokenSchema, fields: { ...tokenSchema.fields, ...fields }, indexes }] });
const uniqueMarkerIndex = withToken({ indexes: [{ name: tokenIndex, fields: [markerColumn], unique: true }] });

for (const attachment of [undefined, 'test attachment']) {
  test(`proves the marker addition and its inverse in ${attachment ?? 'main'}`, async (t) => {
    const f = plannerFixture(t, { attachment });
    const result = await f.plan();
    const table = `"${f.schema}"."${tokenTable}"`;
    assert.deepEqual(result.forward, [
      `ALTER TABLE ${table} ADD COLUMN "${markerColumn}" TEXT;`,
      `CREATE INDEX "${f.schema}"."${tokenIndex}" ON "${tokenTable}" ("grant_id");`,
    ]);
    assert.deepEqual(result.inverse, [`DROP INDEX "${f.schema}"."${tokenIndex}";`, `ALTER TABLE ${table} DROP COLUMN "${markerColumn}";`]);
    assert.equal(result.plan.changes[0].tableSchema, f.schema);
    assertForwardAndInverse(f, result);
  });
}

// AUTH-71 amendment case 4: SQLite resolves comments, quoting and case; the catalog column is compliant.
for (const definition of [
  `"${markerColumn.toUpperCase()}" /* inline comment */ TEXT DEFAULT (NULL)`,
  `${markerColumn} "TEXT" DEFAULT NULL`,
  `${markerColumn} VARCHAR(255) DEFAULT ((NULL)) -- trailing comment\n`,
  `"${markerColumn}" TEXT DEFAULT (/* comment */ NULL)`,
]) {
  test(`accepts an existing compliant marker declared as ${JSON.stringify(definition)}`, async (t) => {
    const f = plannerFixture(t, { marker: `, ${definition}`, strict: '' });
    const result = await f.plan();
    assert.ok(result.forward.every((statement) => !statement.includes('ADD COLUMN')));
    assertForwardAndInverse(f, result, definition.match(/^"?([^"\s]+)/)[1]);
  });
}

test('refuses a model whose stated namespace key is absent, then plans once it is mapped', async (t) => {
  const f = plannerFixture(t);
  // An app-owned table under the conventional name must never stand in for the missing mapping.
  f.db.exec('CREATE TABLE tenant_auth_users (id TEXT PRIMARY KEY)');
  const library = { ...auth, tables: [tokenSchema, { modelName: 'users', fields: { id: { type: 'string', required: true }, name: { type: 'string' } } }] };
  const adapter = drizzleAdapter();
  adapter.drizzle.namespace = { enabled: false };
  await assert.rejects(f.plan(library, adapter), /the Drizzle registry \(adapter\.drizzle\.schema\) has no users key/);
  adapter.drizzle.schema.users = sqliteTable('runtime_users', { id: text('id').primaryKey(), name: text('name') });
  const { forward } = await f.plan(library, adapter);
  assert.ok(forward.some((statement) => statement.includes('runtime_users')) && !forward.some((statement) => statement.includes('tenant_auth_users')));
});

test('accepts SQLite type spellings of existing columns and an explicit NULL marker default', async (t) => {
  const f = plannerFixture(t, { strict: '' });
  f.db.exec(`ALTER TABLE ${tokenTable} ADD COLUMN expires_at DATETIME; ALTER TABLE ${tokenTable} ADD COLUMN revoked BOOLEAN;`);
  const library = withToken({ fields: {
    expires_at: { type: 'date' }, revoked: { type: 'boolean' }, [markerColumn]: { type: 'string', defaultValue: null },
  } });
  assertForwardAndInverse(f, await f.plan(library));
});

test('accepts views and triggers that name their columns, and an unrelated virtual table', async (t) => {
  const f = plannerFixture(t);
  f.db.exec(`
    CREATE VIEW test_named AS SELECT id, grant_id FROM ${tokenTable};
    CREATE TEMP VIEW test_temp_named(a) AS SELECT id FROM main.${tokenTable};
    CREATE TRIGGER test_parent_named AFTER DELETE ON parent BEGIN SELECT 1; END;
  `);
  addVirtualTable(f, 'test_search', 'fts5(body)');
  assertForwardAndInverse(f, await f.plan());
});

// Each refusal names the object. Where the schema can be corrected in place, planning then succeeds (corrective retry).
const dropMarker = `ALTER TABLE ${tokenTable} DROP COLUMN ${markerColumn}`;
const refusals = [
  // Marker shape and capacity, from SQLite's own metadata (item 1).
  ['a required marker', { marker: `, ${markerColumn} TEXT NOT NULL DEFAULT 'test-id'` }, '', /nullable, writable TEXT column/, dropMarker],
  ['an integer marker', { marker: `, ${markerColumn} INTEGER` }, '', /nullable, writable TEXT column/, dropMarker],
  ['a BLOB marker', { marker: `, ${markerColumn} BLOB`, strict: '' }, '', /nullable, writable TEXT column/, dropMarker],
  ['an ANY marker', { marker: `, ${markerColumn} ANY` }, '', /stores the configured placement index ID/, dropMarker],
  ['a generated marker', { marker: `, ${markerColumn} TEXT AS (id)` }, '', /nullable, writable TEXT column/, dropMarker],
  ['a nonconstant default', { marker: `, ${markerColumn} TEXT DEFAULT (CASE WHEN random() = 0 THEN 'x' END)` }, '', /NULL default/, dropMarker],
  ['a unique marker', { marker: `, ${markerColumn} TEXT UNIQUE` }, '', /index main\.sqlite_autoindex_\S+ depends on the marker/],
  ['a marker foreign key', { marker: `, ${markerColumn} TEXT REFERENCES parent(id)` }, '', /marker has a foreign key to parent/],
  ['a marker CHECK', { marker: `, ${markerColumn} TEXT CHECK (length(${markerColumn}) < 10)` }, '',
    /CHECK constraint or generated column of table main\.\S+ depends on the marker/],
  ['a generated dependency', { marker: `, ${markerColumn} TEXT, test_derived INT AS (length(${markerColumn}))` }, '',
    /CHECK constraint or generated column/, `ALTER TABLE ${tokenTable} DROP COLUMN test_derived`],
  ['a partial index on the marker', { marker: `, ${markerColumn} TEXT` },
    `CREATE INDEX test_partial ON ${tokenTable}(id) WHERE ${markerColumn} IS NOT NULL`, /index main\.test_partial depends on the marker/,
    'DROP INDEX test_partial'],
  ['an incoming foreign key to the marker', { marker: `, ${markerColumn} TEXT` },
    `CREATE TABLE test_marker_child (ref TEXT REFERENCES ${tokenTable}(${markerColumn}))`,
    /foreign key on main\.test_marker_child already has no unique parent key/, 'DROP TABLE test_marker_child'],
  ['a TEMP view of the marker', { marker: `, ${markerColumn} TEXT` },
    `CREATE TEMP VIEW test_temp_marker AS SELECT ${markerColumn} FROM main.${tokenTable}`, /view temp\.test_temp_marker depends on the marker/,
    'DROP VIEW temp.test_temp_marker'],
  // Implicit column dependencies, in persistent and TEMP schemas (item 3).
  ['a view with an explicit column list over SELECT *', {}, `CREATE VIEW test_listed(a, b, c, d) AS SELECT * FROM ${tokenTable}`,
    /view main\.test_listed depends on an affected table/, 'DROP VIEW test_listed'],
  ['a TEMP view with an explicit column list', {}, `CREATE TEMP VIEW test_temp_listed(a, b, c, d) AS SELECT * FROM main.${tokenTable}`,
    /view temp\.test_temp_listed depends on an affected table/, 'DROP VIEW temp.test_temp_listed'],
  ['a SELECT * view', {}, `CREATE VIEW test_star AS SELECT * FROM ${tokenTable}`, /view main\.test_star depends/, 'DROP VIEW test_star'],
  ['a positional INSERT trigger on another table', {},
    `CREATE TRIGGER test_positional AFTER INSERT ON parent BEGIN INSERT INTO ${tokenTable} VALUES (new.id, NULL, NULL); END`,
    /trigger main\.test_positional depends on the affected table/, 'DROP TRIGGER test_positional'],
  ['a TEMP positional INSERT trigger', {},
    `CREATE TEMP TRIGGER test_temp_positional AFTER INSERT ON main.parent BEGIN INSERT INTO ${tokenTable} VALUES (new.id, NULL, NULL); END`,
    /trigger temp\.test_temp_positional depends on the affected table/, 'DROP TRIGGER temp.test_temp_positional'],
  ['a trigger on the token table', {}, `CREATE TRIGGER test_token_trigger AFTER UPDATE ON ${tokenTable} BEGIN SELECT 1; END`,
    /trigger main\.test_token_trigger is on the affected table/, 'DROP TRIGGER test_token_trigger'],
  ['a TEMP trigger on the tracker', {}, `CREATE TEMP TRIGGER test_tracker_trigger AFTER UPDATE ON main.${tracker} BEGIN SELECT 1; END`,
    /trigger temp\.test_tracker_trigger is on the affected table/, 'DROP TRIGGER temp.test_tracker_trigger'],
  ['a NATURAL JOIN view over a table gaining columns', {},
    `CREATE TABLE test_other (id TEXT, ${markerColumn} TEXT); CREATE VIEW test_natural AS SELECT ${tokenTable}.id FROM ${tokenTable} NATURAL JOIN test_other`,
    /view main\.test_natural depends on the affected table/, 'DROP VIEW test_natural'],
  ['a TEMP NATURAL JOIN view', {},
    `CREATE TABLE test_other (id TEXT, ${markerColumn} TEXT); CREATE TEMP VIEW test_natural AS SELECT ${tokenTable}.id FROM main.${tokenTable} NATURAL JOIN main.test_other`,
    /view temp\.test_natural depends on the affected table/, 'DROP VIEW temp.test_natural'],
  ['a USING join view over a table gaining columns', {},
    `CREATE TABLE test_other (id TEXT, ${markerColumn} TEXT); CREATE TABLE test_third (${markerColumn} TEXT, label TEXT);
     CREATE VIEW test_using AS SELECT label FROM ${tokenTable} JOIN test_other JOIN test_third USING (${markerColumn})`,
    /view main\.test_using depends on the affected table/, 'DROP VIEW test_using'],
  ['a TEMP view over a wildcard subquery', {},
    `CREATE TABLE test_other (id TEXT, ${markerColumn} TEXT); CREATE TEMP VIEW test_wildcard AS SELECT id FROM main.test_other
     WHERE EXISTS (SELECT 1 FROM (SELECT * FROM main.${tokenTable}) WHERE ${markerColumn} = 'test-x')`,
    /view temp\.test_wildcard depends on the affected table/, 'DROP VIEW temp.test_wildcard'],
  ['a trigger on another table that writes the tracker', {},
    `CREATE TRIGGER test_tracker_writer AFTER INSERT ON parent BEGIN UPDATE ${tracker} SET version = 9; END`,
    /trigger main\.test_tracker_writer depends on the affected table main\._superfunctions_schema_versions/, 'DROP TRIGGER test_tracker_writer'],
  ['an incoming foreign key that already lacks a unique parent key', {},
    `CREATE TABLE test_bad_child (ref TEXT REFERENCES ${tokenTable}(legacy_id))`,
    /foreign key on main\.test_bad_child already has no unique parent key/, 'DROP TABLE test_bad_child'],
  ['a correlated subquery that an added column would capture', {},
    `CREATE TABLE test_outer (id TEXT, test_extra TEXT);
     CREATE VIEW test_correlated AS SELECT id FROM test_outer WHERE EXISTS (SELECT 1 FROM ${tokenTable} WHERE test_extra = 'test-selected')`,
    /view main\.test_correlated binds the added column main\.\S+\.test_extra/, 'DROP VIEW test_correlated',
    withToken({ fields: { test_extra: { type: 'string' } } })],
  // Changes the empty copy cannot prove against existing rows.
  ['a required new column', {}, '', /planned column main\.\S+\.test_required is required or has a default/, '',
    withToken({ fields: { test_required: { type: 'string', required: true } } })],
  ['a new column with a default', {}, '', /planned column main\.\S+\.test_status is required or has a default/, '',
    withToken({ fields: { test_status: { type: 'string', defaultValue: 'test-active' } } })],
  ['a unique index over duplicate rows', {}, `INSERT INTO ${tokenTable} (id, legacy_id) VALUES ('test-duplicate', 'test-legacy')`,
    /duplicate keys for the planned unique index test_token_lookup/, `DELETE FROM ${tokenTable} WHERE id = 'test-duplicate'`,
    withToken({ indexes: [{ name: tokenIndex, fields: ['legacy_id'], unique: true }] })],
  ['an unsupported column change', {}, '', /column main\.\S+\.legacy_id differs from the library schema/, '',
    withToken({ fields: { legacy_id: { type: 'string', required: true } } })],
  // AUTH-71 amendment case 3 (item 5); the corrected library plans.
  ['a planned unique index on the marker', {}, '', /planned index main\.test_token_lookup would depend on the marker/, '', uniqueMarkerIndex],
];
for (const [label, options, ddl, diagnostic, repair, library] of refusals) {
  test(`refuses ${label}${repair === undefined ? '' : ', then plans once corrected'}`, async (t) => {
    const f = plannerFixture(t, options);
    if (ddl) f.db.exec(ddl);
    await assertRefused(f, diagnostic, library);
    if (repair === undefined) return;
    if (repair) f.db.exec(repair);
    assertForwardAndInverse(f, await f.plan());
  });
}

test('refuses a virtual table over the token table, then plans once it is removed', async (t) => {
  const f = plannerFixture(t);
  addVirtualTable(f, 'test_token_search', `fts5(legacy_id, content='${tokenTable}')`);
  await assertRefused(f, /virtual table main\.test_token_search depends on an affected table/);
  removeVirtualTable(f, 'test_token_search');
  assertForwardAndInverse(f, await f.plan());
});

// A needed index name already held by another object, compared case-insensitively, in any database (item 4).
for (const [kind, ddl] of [
  ['table', (name) => `CREATE TABLE ${name}(id)`],
  ['view', (name) => `CREATE VIEW ${name} AS SELECT id FROM parent`],
  ['trigger', (name) => `CREATE TRIGGER ${name} AFTER INSERT ON parent BEGIN SELECT 1; END`],
  ['index', (name) => `CREATE INDEX ${name} ON parent(id)`],
]) {
  for (const [where, schema] of [['the target database', 'main'], ['another attachment', 'test other']]) {
    test(`names a case-folded ${kind} collision in ${where}`, async (t) => {
      const f = plannerFixture(t);
      if (schema !== 'main') f.db.exec(`ATTACH DATABASE ':memory:' AS "${schema}"; CREATE TABLE "${schema}".parent (id TEXT);`);
      const collision = tokenIndex.toUpperCase();
      f.db.exec(ddl(`"${schema}".${collision}`));
      await assertRefused(f, new RegExp(`index name ${tokenIndex} is occupied by ${kind} ${schema}\\.${collision}`));
    });
  }
}

test('refuses a replacement that removes an incoming foreign key parent key, then plans once corrected', async (t) => {
  const f = plannerFixture(t);
  f.db.exec(`
    CREATE UNIQUE INDEX ${tokenIndex} ON ${tokenTable}(legacy_id);
    CREATE TABLE test_legacy_child (legacy TEXT REFERENCES ${tokenTable}(legacy_id));
    INSERT INTO test_legacy_child VALUES ('test-legacy');
  `);
  await assertRefused(f, /incoming foreign key on main\.test_legacy_child without a unique parent key/);
  assert.throws(() => f.db.exec("INSERT INTO test_legacy_child VALUES ('test-missing')"), /FOREIGN KEY constraint/);
  f.db.exec(`CREATE UNIQUE INDEX test_alternate ON ${tokenTable}(legacy_id);`);
  assertForwardAndInverse(f, await f.plan());
});

test('the inverse restores a replaced partial unique index in an attachment', async (t) => {
  const f = plannerFixture(t, { attachment: 'data' });
  const original = `CREATE UNIQUE INDEX ${tokenIndex.toUpperCase()} ON ${tokenTable}(legacy_id) WHERE grant_id IS NOT NULL`;
  f.db.exec(original.replace('INDEX ', 'INDEX data.'));
  const result = await f.plan();
  assert.deepEqual(result.plan.changes[0].changedIndexes.map(({ name, current }) => [name, current.sqliteDefinition]),
    [[tokenIndex, original.replace('INDEX ', 'INDEX "data".') + ';']]);
  assertForwardAndInverse(f, result);
  assert.equal(f.db.prepare('SELECT sql FROM data.sqlite_schema WHERE name = ? COLLATE NOCASE').get(tokenIndex).sql, original);
  f.db.exec(`INSERT INTO ${f.target} (id, legacy_id) VALUES ('test-outside', 'test-legacy')`);
  assert.throws(() => f.db.exec(`INSERT INTO ${f.target} (id, legacy_id, grant_id) VALUES ('test-inside', 'test-legacy', 'test-grant')`),
    /UNIQUE constraint/);
});

test('refuses a Drizzle column whose name runtime casing could change', async (t) => {
  const f = plannerFixture(t);
  const before = f.catalog();
  await assert.rejects(f.plan(withToken({ fields: { testExtra: { type: 'string' } } }), drizzleAdapter({ testExtra: text() })),
    /Drizzle column testExtra of oauth_provider_tokens infers its name from the key/);
  assert.equal(f.catalog(), before);
});

test('refuses a configured placement ID that is not a nonempty UTF-8 string', async (t) => {
  const f = plannerFixture(t);
  await assertRefused(f, /statically known nonempty UTF-8 string/, { ...auth, placementIndexId: '' });
  await assertRefused(f, /not statically known/, { ...auth, placementIndexId: { unresolved: 'process.env.TEST_INDEX_ID' } });
  assert.equal((await f.plan({ ...auth, placementIndexId: indexId })).plan.toVersion, 4);
});

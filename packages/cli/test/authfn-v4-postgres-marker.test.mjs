import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import {
  assertPostgresAuthFnMarker, assertPostgresPlanClaims, assertPostgresSingleLineIdentifiers,
} from '../src/utils/authfn-marker-schema.ts';
import { incomingForeignKey, markerColumn, postgresMarkerFixture, tokenIndex, tokenIndexObject, tokenSchema, tokenTable } from './helpers/postgres-marker-fixture.mjs';

// The CLI sources import siblings with .js specifiers; load the TypeScript files instead.
register('data:text/javascript,' + encodeURIComponent(`
  export const resolve = (specifier, context, next) => next(
    context.parentURL?.includes('/packages/cli/src/') ? specifier.replace(/^(\\..*)\\.js$/, '$1.ts') : specifier, context);
`), import.meta.url);
const { introspectPostgresMarker, introspectPostgresSchemaObjects } = await import('../src/utils/introspection.ts');

const addIndex = { name: tokenIndex, columns: ['grant_id'], unique: false };
const addMarker = { tableName: tokenTable, action: 'alter', missingColumns: [markerColumn], missingIndexes: [addIndex] };
const replaceIndex = {
  ...addMarker,
  missingIndexes: [],
  changedIndexes: [{ name: tokenIndex, current: { columns: ['legacy_id'], unique: true }, required: addIndex }],
};

async function verify(options, diff = addMarker, schema = tokenSchema) {
  const db = { query: postgresMarkerFixture(options) };
  const catalog = await introspectPostgresMarker(db, tokenTable, markerColumn, [tokenIndex]);
  assertPostgresAuthFnMarker(tokenTable, catalog, schema, diff);
  const { schema: name, identifierLimit } = catalog;
  const objects = await introspectPostgresSchemaObjects(db, name, [tokenIndex]);
  assertPostgresPlanClaims(name, identifierLimit, [{
    kind: 'index', name: tokenIndex, table: tokenTable, namespace: 'tenant_auth', replaces: Boolean(diff.changedIndexes?.length),
  }], objects);
  return catalog;
}

test('allows the nullable text addition and resolves its schema', async () => {
  const catalog = await verify();
  assert.equal(catalog.schema, 'Tenant.OAuth');
  assert.equal(catalog.table.name, tokenTable);
});

test('accepts a verified pre-existing varchar marker with a NULL default', async () => {
  const catalog = await verify({ marker: { data_type: 'character varying', character_maximum_length: 255, column_default: 'NULL::character varying' } },
    { ...addMarker, missingColumns: [] });
  const { dataType, maxLength, defaultValue } = catalog.table.columns.find(({ columnName }) => columnName === markerColumn);
  assert.deepEqual([catalog.schema, dataType, maxLength, defaultValue],
    ['Tenant.OAuth', 'character varying', 255, 'NULL::character varying']);
});

for (const [condition, marker] of Object.entries({
  'not nullable': { is_nullable: 'NO' },
  'non-NULL default': { column_default: "'test-marker'::text" },
  'too short': { data_type: 'character varying', character_maximum_length: 254 },
  'generated value': { is_generated: 'ALWAYS' },
  'domain restriction': { domain_name: 'test_restricted_text' },
})) {
  test(`refuses a marker with ${condition}`, async () => {
    await assert.rejects(verify({ marker }), /placement_retired_index_id.*nullable, writable string/);
  });
}

for (const [kind, name] of [
  ['index', 'test_expression_idx'],
  ['index', 'test_partial_expression_idx'],
  ['generated column', 'test_derived_marker'],
  ['write rule', 'test_insert_rule'],
  ['policy', 'test_write_policy'],
  ['constraint', 'test_unvalidated_check'],
]) {
  test(`names unresolved ${kind} ${name}`, async () => {
    await assert.rejects(verify({ dependencies: [{ kind, name }] }), new RegExp(`${kind} ${name}`));
  });
}

test('refuses row-level security and a database encoding that cannot represent all IDs', async () => {
  await assert.rejects(verify({ relation: { row_security: true } }), /row-level security.*tenant_auth_oauth_provider_tokens/);
  await assert.rejects(verify({ relation: { encoding: 'LATIN1' } }), /database encoding \(LATIN1\)/);
});

for (const kind of ['table', 'view', 'materialized view', 'index', 'sequence', 'trigger']) {
  test(`refuses a same-schema ${kind} and ignores a matching object in another schema`, async () => {
    const object = { kind, name: tokenIndex };
    await assert.rejects(verify({ objects: [object] }), new RegExp(`occupied by ${kind} ${tokenIndex}`));
    await verify({ objects: [{ ...object, schema: 'other_schema' }] });
  });
}

test('names both claims when a planned table and index share a name', () => {
  const claims = [
    { kind: 'table', name: tokenIndex, table: tokenIndex, namespace: 'sibling' },
    { kind: 'index', name: tokenIndex, table: tokenTable, namespace: 'tenant_auth' },
  ];
  assert.throws(() => assertPostgresPlanClaims('Tenant.OAuth', 63, claims, []),
    /index Tenant\.OAuth\.test_token_lookup.*tenant_auth migration plan.*table Tenant\.OAuth\.test_token_lookup.*sibling migration plan/);
});

test('a standalone type reserves a table name only in its own schema', async () => {
  const schema = 'Tenant.OAuth';
  const object = { kind: 'domain', name: tokenIndex, type_only: true };
  const claims = [{ kind: 'table', name: tokenIndex, table: tokenIndex, namespace: 'sibling' }];
  for (const objectSchema of [schema, 'other_schema']) {
    const db = { query: postgresMarkerFixture({ objects: [{ ...object, schema: objectSchema }] }) };
    const objects = await introspectPostgresSchemaObjects(db, schema, [tokenIndex]);
    const plan = () => assertPostgresPlanClaims(schema, 63, claims, objects);
    if (objectSchema === schema) assert.throws(plan, /occupied by domain test_token_lookup/);
    else plan();
  }
  await verify({ objects: [object] });
});

test('refuses replacement of a unique index supporting an incoming foreign key on another column', async () => {
  await assert.rejects(verify({ objects: [incomingForeignKey] }, replaceIndex),
    /cannot replace index Tenant\.OAuth\.test_token_lookup because foreign key test_token_parent_fk on test_child depends on it/);
  const correctedIndex = tokenIndexObject();
  await verify({ objects: [correctedIndex] }, replaceIndex);
});

for (const [metadata, description] of [
  ['replica_identity', 'replica identity'],
  ['nulls_not_distinct', 'NULLS NOT DISTINCT'],
]) {
  test(`refuses replacement of a ${description} index`, async () => {
    const index = tokenIndexObject({ [metadata]: true });
    await assert.rejects(verify({ objects: [index] }, replaceIndex),
      new RegExp(`cannot replace ${description} index Tenant\\.OAuth\\.test_token_lookup`));
  });
}

test('names both indexes when a partition prevents replacement', async () => {
  const parent_index = '"Tenant.OAuth".test_parent_index';
  const index = tokenIndexObject({ parent_index });
  await assert.rejects(verify({ objects: [index] }, replaceIndex),
    /cannot replace index Tenant\.OAuth\.test_token_lookup attached to partitioned index "Tenant\.OAuth"\.test_parent_index/);
});

test('refuses an index planned on the retirement marker itself', async () => {
  const index = { name: tokenIndex, fields: [markerColumn] };
  await assert.rejects(verify({}, addMarker, { ...tokenSchema, indexes: [index] }), /planned index.*would depend on the marker/);
});

test('refuses a sibling index claim on the marker of a resolved token table only', () => {
  const claim = { kind: 'index', name: 'test_sibling_idx', table: tokenTable, namespace: 'tenant', columns: ['id', markerColumn] };
  const markerTables = new Set([tokenTable]);
  assert.throws(() => assertPostgresPlanClaims('Tenant.OAuth', 63, [claim], [], markerTables),
    /index Tenant\.OAuth\.test_sibling_idx for table Tenant\.OAuth\.tenant_auth_oauth_provider_tokens in the tenant migration plan: index would depend on the AuthFn retirement marker/);
  assertPostgresPlanClaims('Tenant.OAuth', 63, [{ ...claim, columns: ['id'] }], [], markerTables);
  assertPostgresPlanClaims('Tenant.OAuth', 63, [{ ...claim, table: 'test_other_table' }], [], markerTables);
});

test('refuses every line terminator in a name that generated comments repeat', () => {
  const plan = (diff, tables = []) => [{ plan: { namespace: 'tenant_auth', changes: [diff] }, tables }];
  for (const separator of ['\n', '\r', '\u2028', '\u2029']) {
    const name = `test_note${separator}DROP TABLE test_child; --`;
    for (const diff of [
      { ...addMarker, extraColumns: [name] },
      { ...addMarker, columnChanges: [{ column: name, change: 'changed to NOT NULL' }] },
      { tableName: name, action: 'drop' },
      { ...addMarker, missingIndexes: [{ ...addIndex, name }] },
    ]) {
      assert.throws(() => assertPostgresSingleLineIdentifiers('Tenant.OAuth', plan(diff)), /contains a line break/);
    }
    const created = { ...tokenSchema, fields: { ...tokenSchema.fields, note: { type: 'string', fieldName: name } } };
    assert.throws(() => assertPostgresSingleLineIdentifiers('Tenant.OAuth', plan(addMarker, [created])), /column .*contains a line break/);
    assert.throws(() => assertPostgresSingleLineIdentifiers(`Tenant${separator}OAuth`, []), /schema .*contains a line break/);
  }
  assertPostgresSingleLineIdentifiers('Tenant.OAuth', plan(replaceIndex, [tokenSchema]));
});

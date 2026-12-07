import assert from 'node:assert/strict';
import test from 'node:test';
import { introspectPostgresMarker } from '../src/utils/introspection.ts';
import { assertPostgresAuthFnMarker } from '../src/utils/authfn-marker-schema.ts';
import { incomingForeignKey, markerColumn, postgresMarkerFixture, tokenIndex, tokenSchema, tokenTable } from './helpers/postgres-marker-fixture.mjs';

const addIndex = { name: tokenIndex, columns: ['grant_id'], unique: false };
const addMarker = { tableName: tokenTable, action: 'alter', missingColumns: [markerColumn], missingIndexes: [addIndex] };
const replaceIndex = {
  ...addMarker,
  missingIndexes: [],
  changedIndexes: [{ name: tokenIndex, current: { columns: ['legacy_id'], unique: true }, required: addIndex }],
};

async function verify(options, diff = addMarker, earlier = [], schema = tokenSchema) {
  const catalog = await introspectPostgresMarker({ query: postgresMarkerFixture(options) }, tokenTable, markerColumn, [tokenIndex]);
  assertPostgresAuthFnMarker(tokenTable, catalog, schema, diff, earlier);
  return catalog;
}

test('allows the nullable text addition and resolves its schema', async () => {
  const catalog = await verify();
  assert.equal(catalog.schema, 'Tenant.OAuth');
  assert.equal(catalog.table.name, tokenTable);
});

test('accepts a verified pre-existing varchar marker with a NULL default', async () => {
  await verify({ marker: { data_type: 'character varying', character_maximum_length: 255, column_default: 'NULL::character varying' } },
    { ...addMarker, missingColumns: [] });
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

test('refuses an earlier plan claiming the index name in its creation schema', async () => {
  const claim = { kind: 'table', name: tokenIndex, namespace: 'sibling', schema: 'Tenant.OAuth' };
  await assert.rejects(verify({}, addMarker, [claim]), /claimed by table test_token_lookup in the sibling migration plan/);
  await verify({}, addMarker, [{ ...claim, schema: 'other_schema' }]);
});

test('refuses replacement of a unique index supporting an incoming foreign key on another column', async () => {
  await assert.rejects(verify({ objects: [incomingForeignKey] }, replaceIndex),
    /cannot replace index Tenant\.OAuth\.test_token_lookup because foreign key test_token_parent_fk on test_child depends on it/);
  const correctedIndex = { kind: 'index', name: tokenIndex, owner_oid: '42' };
  await verify({ objects: [correctedIndex] }, replaceIndex);
});

test('refuses replacement of an index selected as replica identity', async () => {
  const index = { kind: 'index', name: tokenIndex, owner_oid: '42', replica_identity: true };
  await assert.rejects(verify({ objects: [index] }, replaceIndex), /cannot replace replica identity index Tenant\.OAuth\.test_token_lookup/);
});

test('refuses an index planned on the retirement marker itself', async () => {
  const index = { name: tokenIndex, fields: [markerColumn] };
  await assert.rejects(verify({}, addMarker, [], { ...tokenSchema, indexes: [index] }), /planned index.*would depend on the marker/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  expressionColumns,
  markerSchemaProblem,
  mysqlCatalogExpressionColumns,
  OAUTH_MARKER_COLUMN as marker,
} from '../src/utils/authfn-marker-schema.ts';

const planned = { type: 'string', maxLength: 255 };
const column = {
  dataType: 'varchar', maxLength: 255, isNullable: true, defaultValue: null,
  isPrimaryKey: false, isUnique: false,
};

test('uses the effective MySQL charset for both existing and added columns', () => {
  for (const charset of ['utf8mb4', 'latin1', 'utf8mb3', undefined]) {
    const result = charset === 'utf8mb4' ? undefined : /effective MySQL character set/;
    for (const metadata of [
      { dependencies: [], column: { ...column, characterSet: charset }, inheritedCharset: 'utf8mb4' },
      { dependencies: [], inheritedCharset: charset },
    ]) {
      const problem = markerSchemaProblem('mysql', metadata, planned);
      if (result) assert.match(problem, result);
      else assert.equal(problem, undefined);
    }
  }
});

test('requires PostgreSQL UTF8 for both existing and added columns', () => {
  for (const databaseEncoding of ['UTF8', 'LATIN1', 'SQL_ASCII', undefined]) {
    for (const existingColumn of [column, undefined]) {
      const problem = markerSchemaProblem('postgres', { column: existingColumn, dependencies: [], databaseEncoding }, planned);
      if (databaseEncoding === 'UTF8') assert.equal(problem, undefined);
      else assert.match(problem, /PostgreSQL database encoding/);
    }
  }
});

test('follows generated columns to downstream indexes, triggers and CHECKs', () => {
  const metadata = {
    column: { ...column, characterSet: 'utf8mb4' },
    dependencies: [
      { kind: 'index', name: 'test-index', columns: ['hash'] },
      { kind: 'trigger', name: 'test-trigger', columns: ['hash'] },
      { kind: 'CHECK', name: 'test-check', columns: ['folded'] },
      { kind: 'generated column', name: 'hash', generates: 'hash', columns: ['FOLDED'] },
      { kind: 'generated column', name: 'folded', generates: 'folded', columns: [marker.toUpperCase()] },
    ],
  };
  const problem = markerSchemaProblem('mysql', metadata);
  for (const { name } of metadata.dependencies) assert.ok(problem?.includes(name), name);
  assert.match(markerSchemaProblem('mysql', {
    ...metadata, dependencies: [{ kind: 'index', name: 'test-unknown', columns: null }],
  }), /unresolved schema objects.*test-unknown/);
});

test('distinguishes quoted identifiers from literals and comments in CHECK clauses', () => {
  const problem = (clause, mode, read = (sql, sqlMode) => expressionColumns(sql, 'mysql', sqlMode)) => markerSchemaProblem('mysql', {
    column: { ...column, characterSet: 'utf8mb4' },
    dependencies: [{ kind: 'CHECK', name: 'test-check', columns: read(clause, mode) }],
  });
  assert.equal(problem("length(id) > 0 AND id <> '" + marker + "' /* " + marker + " */"), undefined);
  assert.equal(problem('id <> "' + marker + '"'), undefined);
  assert.equal(problem("id <> 'it\\'s " + marker + "'"), undefined);
  assert.match(problem('length(`' + marker + '`) < 12'), /CHECK test-check/);
  assert.match(problem('length("' + marker + '") < 12', 'ANSI_QUOTES'), /CHECK test-check/);
  const catalogLiteral = String.raw`_utf8mb4\'it\\\'s ${marker}\'`;
  assert.equal(problem('id <> ' + catalogLiteral, 'NO_BACKSLASH_ESCAPES', mysqlCatalogExpressionColumns), undefined);
  assert.match(problem(marker + ' <> ' + catalogLiteral, '', mysqlCatalogExpressionColumns), /CHECK test-check/);
  assert.match(problem(null), /unresolved schema objects/);
});

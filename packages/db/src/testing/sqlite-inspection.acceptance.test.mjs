import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readSqliteModel } from '../adapters/sqlite-metadata.ts';
import {
  expectedKeys, fieldColumns, readStoredRows, seedStatements, table, virtualTableStatement,
} from './sqlite-inspection-fixture.mjs';

const hideDdl = [/SELECT sql FROM/g, 'SELECT NULL FROM'];
const unverifiedForeignKeys = 'Could not verify complete SQLite foreign-key metadata';
const unverifiedCatalogOrder = 'Could not verify the SQLite catalog lookup order';

function rewriteQuery(query, ...replacements) {
  return (sql, params) => query(replacements.reduce((statement, [pattern, replacement]) =>
    statement.replace(pattern, replacement), sql), params);
}

function captureQuery(query, statements) {
  return (sql, params) => {
    statements.push({ sql, params });
    return query(sql, params);
  };
}

function assertResolved(result, { schema, onDelete }) {
  assert.equal(result.status, 'ok');
  assert.equal(result.inspection.schema, schema);
  assert.equal(result.inspection.foreignKeys[0].onDelete, onDelete);
}

function assertNoCollation(statements) {
  assert.ok(statements.length > 0);
  for (const { sql } of statements) assert.doesNotMatch(sql, /\bCOLLATE\b/i);
}

function openNodeSqlite(t, seed = seedStatements) {
  const db = new DatabaseSync(':memory:');
  let open = true;
  const close = () => {
    if (open) {
      db.close();
      open = false;
    }
  };
  t.after(close);
  for (const sql of seed) db.exec(sql);
  const query = async (sql, params = []) => db.prepare(sql).all(...params);
  return { db, query, close };
}

test('reads mapped SQLite columns and constraints without changing rows', async (t) => {
  const { query, close } = openNodeSqlite(t);
  const before = await readStoredRows(query);
  const statements = [];
  const result = await readSqliteModel(captureQuery(query, statements), { table, columns: fieldColumns });

  assert.equal(result.status, 'ok');
  const { foreignKeys, ...mapping } = result.inspection;
  assert.deepEqual(mapping, { table, schema: 'main', columns: fieldColumns });
  const sorted = (keys) => [...keys].sort((a, b) => a.sourceColumns[0].localeCompare(b.sourceColumns[0]));
  assert.deepEqual(sorted(foreignKeys), sorted(expectedKeys));
  assert.equal(before[0][0].restrict_parent, null);
  assert.deepEqual(statements.map(({ params }) => params), [[table], [table, table, 'main']]);
  assert.ok(statements.every(({ sql }) => !sql.includes(table)));
  assert.deepEqual(await readStoredRows(query), before);

  const emptyMapping = { table: 'no_references', columns: { id: 'entry_id' } };
  assert.deepEqual(await readSqliteModel(query, emptyMapping), {
    status: 'ok',
    inspection: { ...emptyMapping, schema: 'main', foreignKeys: [] },
  });
  assert.deepEqual(await readSqliteModel(query, { table: 'missing', columns: {} }), { status: 'missing-table' });
  assert.deepEqual(await readSqliteModel(query, { table, columns: { wrong: 'missing' } }), {
    status: 'missing-column',
    field: 'wrong',
  });

  // A closed SQLite connection cannot supply a confirmed empty result.
  close();
  await assert.rejects(readSqliteModel(query, { table: 'no_references', columns: {} }), /closed|not open/i);
});

test('confirms an empty foreign-key list on an FTS5 table with readable DDL', async (t) => {
  const { db, query } = openNodeSqlite(t, []);
  if (!(await query("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'")).length) {
    t.skip('This Node SQLite build does not include FTS5');
    return;
  }
  db.exec(virtualTableStatement);

  const mapping = { table: 'entry_search', columns: { content: 'body' } };
  assert.deepEqual(await readSqliteModel(query, mapping), {
    status: 'ok',
    inspection: { ...mapping, schema: 'main', foreignKeys: [] },
  });
  const withoutDdl = rewriteQuery(query, hideDdl);
  await assert.rejects(readSqliteModel(withoutDdl, mapping), { message: unverifiedForeignKeys });
});

test('uses SQLite lookup order and binds names with SQL punctuation', async (t) => {
  const name = "Odd' name?";
  const { query } = openNodeSqlite(t, [`
    CREATE TABLE "${name}" (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES "${name}"(id));
    CREATE TEMP TABLE "${name}" (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES "${name}"(id) ON DELETE RESTRICT);
    ATTACH ':memory:' AS aux;
  `]);
  const temp = await readSqliteModel(query, { table: name.toUpperCase(), columns: { id: 'ID' } });
  assertResolved(temp, { schema: 'temp', onDelete: 'RESTRICT' });
  assert.equal(temp.inspection.table, name);
  assert.deepEqual(temp.inspection.columns, { id: 'id' });
  const main = await readSqliteModel(query, { table: name, schema: 'main', columns: {} });
  assertResolved(main, { schema: 'main', onDelete: 'NO ACTION' });

  const hiddenCatalogs = [
    ['main sequence', "SELECT name, CASE WHEN name <> 'main' THEN seq END AS seq"],
    ['attached name', "SELECT CASE WHEN name <> 'aux' THEN name END AS name, seq"],
  ];
  for (const [source, projection] of hiddenCatalogs) {
    const suppressed = rewriteQuery(query, [/pragma_database_list\(\)/g,
      `(${projection} FROM pragma_database_list())`]);
    await assert.rejects(readSqliteModel(suppressed, { table: name, columns: {} }),
      { message: unverifiedCatalogOrder }, source);
  }
});

test('selects qualified catalogs with SQLite ASCII case folding', async (t) => {
  const { query } = openNodeSqlite(t, [`
    ATTACH ':memory:' AS cafe;
    ATTACH ':memory:' AS "café";
    CREATE TABLE cafe.entry (id INTEGER PRIMARY KEY);
    CREATE TABLE "café".entry (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES entry(id) ON DELETE RESTRICT);
  `]);
  const mapping = { table: 'entry', schema: 'CAFé', columns: {} };
  const statements = [];
  const captured = captureQuery(query, statements);
  assertResolved(await readSqliteModel(captured, mapping), { schema: 'café', onDelete: 'RESTRICT' });
  assert.deepEqual(await readSqliteModel(captured, { ...mapping, table: 'missing' }), {
    status: 'missing-table',
  });
  assertNoCollation(statements);
});

test('uses native SQLite lookup for case-variant table and catalog names', async (t) => {
  const { query } = openNodeSqlite(t, [`
    ATTACH ':memory:' AS aux;
    CREATE TABLE aux.entry (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES entry(id) ON DELETE RESTRICT);
    ATTACH ':memory:' AS alphabetically_first;
    CREATE TABLE alphabetically_first.entry (id INTEGER PRIMARY KEY);
  `]);
  const statements = [];
  const captured = captureQuery(query, statements);
  const qualified = { table: 'entry', schema: 'AUX', columns: {} };
  const unqualified = { table: 'ENTRY', columns: {} };
  for (const mapping of [qualified, unqualified]) {
    assertResolved(await readSqliteModel(captured, mapping), { schema: 'aux', onDelete: 'RESTRICT' });
  }

  const hiddenName = [/pragma_table_list\(r\.name\)/g,
    '(SELECT NULL AS name, schema, type, ncol FROM pragma_table_list(r.name))'];
  const redacted = rewriteQuery(captured, hiddenName, [/COLLATE NOCASE/gi, 'COLLATE BINARY']);
  for (const mapping of [qualified, unqualified]) {
    await assert.rejects(readSqliteModel(redacted, mapping),
      { message: 'Could not confirm absence in the SQLite catalogs' });
  }
  assertNoCollation(statements);
});

test('bounds the SQLite catalog entries returned when confirming table absence', async (t) => {
  const { query } = openNodeSqlite(t, [`
    CREATE TABLE apple (id INTEGER PRIMARY KEY);
    CREATE TABLE MISSING_x (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE another (id INTEGER PRIMARY KEY);
    ATTACH ':memory:' AS aux;
    CREATE TABLE aux.Other_Table (id INTEGER PRIMARY KEY);
    CREATE TABLE aux.Mississ (id INTEGER PRIMARY KEY);
  `]);
  const checkedCatalogs = [];
  const captureAbsence = async (sql, params) => {
    const rows = await query(sql, params);
    const { checkedCatalogs: catalogs } = JSON.parse(rows[0].metadata);
    if (catalogs) checkedCatalogs.push(...catalogs);
    return rows;
  };
  assert.deepEqual(await readSqliteModel(captureAbsence, { table: 'Missing', columns: {} }), {
    status: 'missing-table',
  });
  assert.deepEqual(checkedCatalogs, [[], [], []]);
});

test('fails if a temp table shadows the selected table between metadata reads', async (t) => {
  const { db, query } = openNodeSqlite(t, ['CREATE TABLE entry (id INTEGER PRIMARY KEY)']);
  const addTempTable = async (sql, params) => {
    const rows = await query(sql, params);
    if (!sql.includes('pragma_foreign_key_list')) db.exec('CREATE TEMP TABLE entry (id INTEGER PRIMARY KEY)');
    return rows;
  };
  await assert.rejects(readSqliteModel(addTempTable, { table: 'entry', columns: {} }),
    { message: 'SQLite table resolution changed during inspection' });
});

test('rejects missing and incomplete SQLite metadata', async (t) => {
  const bomTable = 'bom_reference';
  const { query } = openNodeSqlite(t, [...seedStatements, `
    CREATE TABLE ${bomTable} (id INTEGER PRIMARY KEY, parent INTEGER,
      FOREIGN KEY (parent) \uFEFFREFERENCES ${bomTable}(id) ON DELETE RESTRICT);
    CREATE TABLE implicit_composite (a INTEGER, b INTEGER, ref_a INTEGER, ref_b INTEGER,
      PRIMARY KEY (a, b), FOREIGN KEY (ref_a, ref_b) REFERENCES implicit_composite);
    CREATE INDEX missing ON ${bomTable}(parent);
    ATTACH ':memory:' AS "aux?";
    CREATE TABLE "aux?".attached_only (id INTEGER PRIMARY KEY);
  `]);
  const restrict = await readSqliteModel(query, { table: bomTable, columns: {} });
  assert.equal(restrict.inspection.foreignKeys[0].onDelete, 'RESTRICT');
  const implicit = await readSqliteModel(query, { table: 'implicit_composite', columns: {} });
  assert.deepEqual(implicit.inspection.foreignKeys[0].targetColumns, [null, null]);
  assert.deepEqual(await readSqliteModel(query, { table: 'missing', columns: {} }), { status: 'missing-table' });

  const hideTableListForName = [/pragma_table_list\((r\.name)\)/g, "pragma_table_list($1 || '-hidden')"];
  const hideTableXinfo = [/pragma_table_xinfo\(([^,]+)/g, "pragma_table_xinfo($1 || '-hidden'"];
  const hideForeignKeys = [/pragma_foreign_key_list\(([^,]+)/g, "pragma_foreign_key_list($1 || '-hidden'"];
  const hideTrailingColumn = [/AS f\)\)/g, 'AS f WHERE f.seq = 0))'];
  const unverifiedAbsence = 'Could not confirm absence in the SQLite catalogs';
  const unverifiedAttachedAbsence = 'Could not confirm absence in the attached SQLite catalogs';

  const cases = [
    ['table_list', table, unverifiedAbsence, [/pragma_table_list\(([^)]+)\)/g, "pragma_table_list($1 || '-hidden')"]],
    ['table_list for the mapped table', table, unverifiedAbsence, hideTableListForName],
    ['table_list and table_xinfo for the mapped table', table, unverifiedAbsence, hideTableListForName, hideTableXinfo],
    ['table_list and table_xinfo for an attached table', 'ATTACHED_ONLY', unverifiedAttachedAbsence,
      hideTableListForName, hideTableXinfo],
    ['table_xinfo', table, 'SQLite returned incomplete column metadata for the table', hideTableXinfo],
    ['foreign_key_list', table, unverifiedForeignKeys, hideForeignKeys],
    ['foreign_key_list with BOM-prefixed REFERENCES', bomTable, unverifiedForeignKeys, hideForeignKeys],
    ['schema DDL', 'no_references', unverifiedForeignKeys, hideDdl],
    ['schema DDL with visible foreign keys', table, unverifiedForeignKeys, hideDdl],
    ['explicit target columns', table, unverifiedForeignKeys, ['f."to"', 'NULL']],
    ['one explicit target column', table, unverifiedForeignKeys,
      ['f."to"', 'CASE WHEN f.seq = 0 THEN NULL ELSE f."to" END']],
    ['a whole foreign key', table, unverifiedForeignKeys, [/AS f\)\)/g, 'AS f WHERE f."from" <> \'passive_parent\'))']],
    ['the last column of an explicit composite key', table, unverifiedForeignKeys, hideTrailingColumn],
    ['the last column of an implicit composite key', 'implicit_composite', unverifiedForeignKeys, hideTrailingColumn],
    ['schema names', 'missing', unverifiedAbsence, [/FROM "main"\.sqlite_schema/g,
      'FROM (SELECT NULL AS name, type FROM "main".sqlite_schema)']],
    ['database_list', 'attached_only', unverifiedCatalogOrder,
      [/pragma_database_list\(\)/g, '(SELECT NULL AS name, NULL AS seq WHERE 0)']],
  ];
  for (const [source, name, message, ...replacements] of cases) {
    const suppressed = rewriteQuery(query, ...replacements);
    await assert.rejects(readSqliteModel(suppressed, { table: name, columns: {} }), { message }, source);
  }
  await assert.rejects(readSqliteModel(async () => [], { table, columns: {} }), /Invalid SQLite metadata result/);
});

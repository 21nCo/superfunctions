import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readSqliteModel } from '../adapters/sqlite-metadata.ts';
import { expectedKeys, fieldColumns, readStoredRows, seedStatements, table } from './sqlite-inspection-fixture.mjs';

test('reads mapped SQLite columns and constraints without changing rows', async (t) => {
  const db = new DatabaseSync(':memory:');
  let open = true;
  t.after(() => { if (open) db.close(); });
  for (const sql of seedStatements) db.exec(sql);
  const query = async (sql, params = []) => db.prepare(sql).all(...params);
  const before = await readStoredRows(query);
  const statements = [];
  const result = await readSqliteModel(async (sql, params) => {
    statements.push({ sql, params });
    return query(sql, params);
  }, { table, columns: fieldColumns });

  assert.equal(result.status, 'ok');
  const { foreignKeys, ...mapping } = result.inspection;
  assert.deepEqual(mapping, { table, schema: 'main', columns: fieldColumns });
  const sorted = (keys) => [...keys].sort((a, b) => a.sourceColumns[0].localeCompare(b.sourceColumns[0]));
  assert.deepEqual(sorted(foreignKeys), sorted(expectedKeys));
  assert.equal(before[0][0].restrict_parent, null);
  assert.equal(statements.length, 1);
  assert.equal(statements[0].params[0], table);
  assert.ok(!statements[0].sql.includes(table));
  assert.deepEqual(await readStoredRows(query), before);

  const empty = await readSqliteModel(query, { table: 'no_references', columns: { id: 'entry_id' } });
  assert.equal(empty.status, 'ok');
  assert.deepEqual(empty.inspection.foreignKeys, []);
  assert.deepEqual(await readSqliteModel(query, { table: 'missing', columns: {} }), { status: 'missing-table' });
  assert.deepEqual(await readSqliteModel(query, { table, columns: { wrong: 'missing' } }), {
    status: 'missing-column',
    field: 'wrong',
  });

  // A closed SQLite connection cannot supply a confirmed empty result.
  db.close();
  open = false;
  await assert.rejects(readSqliteModel(query, { table: 'no_references', columns: {} }), /closed|not open/i);
});

test('uses SQLite lookup order and binds names with SQL punctuation', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const name = "Odd' name?";
  db.exec(`
    CREATE TABLE "${name}" (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES "${name}"(id));
    CREATE TEMP TABLE "${name}" (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES "${name}"(id) ON DELETE RESTRICT);
  `);
  const query = async (sql, params) => db.prepare(sql).all(...params);
  const temp = await readSqliteModel(query, { table: name.toUpperCase(), columns: { id: 'ID' } });
  assert.equal(temp.status, 'ok');
  assert.equal(temp.inspection.table, name);
  assert.equal(temp.inspection.schema, 'temp');
  assert.deepEqual(temp.inspection.columns, { id: 'id' });
  assert.equal(temp.inspection.foreignKeys[0].onDelete, 'RESTRICT');
  const main = await readSqliteModel(query, { table: name, schema: 'main', columns: {} });
  assert.equal(main.status, 'ok');
  assert.equal(main.inspection.schema, 'main');
  assert.equal(main.inspection.foreignKeys[0].onDelete, 'NO ACTION');
});

test('rejects unavailable metadata when SQLite supplies no rows from a metadata source', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const sql of seedStatements) db.exec(sql);

  const cases = [
    ['table_list', /pragma_table_list\(([^)]+)\)/g, "pragma_table_list($1 || '-hidden')"],
    ['table_list for the mapped table', /pragma_table_list\((r\.name)\)/g, "pragma_table_list($1 || '-hidden')"],
    ['table_xinfo', /pragma_table_xinfo\(([^,]+)/g, "pragma_table_xinfo($1 || '-hidden'"],
    ['foreign_key_list', /pragma_foreign_key_list\(([^,]+)/g, "pragma_foreign_key_list($1 || '-hidden'"],
    ['schema DDL', /SELECT sql FROM/g, 'SELECT NULL FROM'],
  ];
  for (const [source, expression, replacement] of cases) {
    const query = async (sql, params) => db.prepare(sql.replace(expression, replacement)).all(...params);
    const name = source === 'schema DDL' ? 'no_references' : table;
    await assert.rejects(readSqliteModel(query, { table: name, columns: {} }), source);
  }
  await assert.rejects(readSqliteModel(async () => [], { table, columns: {} }), /Invalid SQLite metadata result/);
});

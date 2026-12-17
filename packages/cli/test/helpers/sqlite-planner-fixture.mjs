import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { markerColumn, tokenSchema, tokenTable } from './postgres-marker-fixture.mjs';

// The CLI sources import siblings with .js specifiers; load the TypeScript files instead.
register('data:text/javascript,' + encodeURIComponent(`
  const cliSource = ${JSON.stringify(new URL('../../src/', import.meta.url).href)};
  export function resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(cliSource) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context);
    }
    return next(specifier, context);
  }
`), import.meta.url);
const { resolveSQLiteAuthFnTarget } = await import('../../src/utils/authfn-v4-sqlite-target.ts');
const { planSQLiteAuthFnUpgrade } = await import('../../src/utils/authfn-v4-sqlite-marker.ts');

export const namespace = 'tenant_auth';
export const tracker = '_superfunctions_schema_versions';
/** A 255-character non-ASCII placement index ID. */
export const indexId = 'é'.repeat(255);
export const auth = { namespace, version: 4, tables: [tokenSchema], placementIndexId: indexId };
/** A Drizzle adapter whose token table has the given extra columns. */
export const drizzleAdapter = (columns = {}) => ({
  type: 'drizzle',
  drizzle: {
    dialect: 'sqlite',
    schema: { oauth_provider_tokens: sqliteTable(tokenTable, { id: text('id').primaryKey(), marker: text(markerColumn), ...columns }) },
    schemaVersionsTable: sqliteTable(tracker, { namespace: text('namespace').primaryKey(), version: integer('version') }),
  },
});
const adapter = drizzleAdapter();

/**
 * A disposable SQLite database at AuthFn v3 with foreign keys on. The token table carries an unrelated
 * CHECK, a generated column, an outgoing foreign key and an incoming one from test_child.
 * With attachment, the AuthFn tables live in a temporary attached database of that name.
 */
export function plannerFixture(t, { attachment, marker = '', strict = 'STRICT' } = {}) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  const dir = attachment && mkdtempSync(join(tmpdir(), 'authfn-sqlite-planner-'));
  t.after(() => {
    db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const schema = attachment ?? 'main';
  if (dir) db.prepare(`ATTACH DATABASE ? AS "${schema}"`).run(join(dir, 'authfn.sqlite'));
  const target = `"${schema}"."${tokenTable}"`;
  db.exec(`
    CREATE TABLE "${schema}".${tracker} (namespace TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
    INSERT INTO "${schema}".${tracker} VALUES ('${namespace}', 3);
    CREATE TABLE "${schema}".parent (id TEXT PRIMARY KEY);
    INSERT INTO "${schema}".parent VALUES ('test-grant');
    CREATE TABLE ${target} (
      id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
      grant_id TEXT REFERENCES parent(id),
      legacy_id TEXT,
      id_length INTEGER GENERATED ALWAYS AS (length(id)) VIRTUAL
      ${marker}
    ) ${strict};
    CREATE TABLE "${schema}".test_child (token_id TEXT REFERENCES ${tokenTable}(id));
    INSERT INTO ${target} (id, grant_id, legacy_id) VALUES ('test-first', 'test-grant', 'test-legacy');
    INSERT INTO "${schema}".test_child VALUES ('test-first');
  `);
  const catalog = () => JSON.stringify(['main', 'temp', ...attachment ? [attachment] : []].map((name) =>
    db.prepare(`SELECT type, name, tbl_name, sql FROM "${name}".sqlite_schema ORDER BY type, name`).all()));
  const version = () => db.prepare(`SELECT version FROM "${schema}".${tracker}`).get().version;
  const plan = async (library = auth, using = adapter) =>
    planSQLiteAuthFnUpgrade(db, using, library, await resolveSQLiteAuthFnTarget(db, using, library, version()));
  return { db, schema, target, catalog, version, plan };
}

/** Unrelated CHECK, generated column and foreign keys still hold, and valid writes are still accepted. */
let rows = 0;
export function assertConstraintsHold(f) {
  const row = `test-row-${++rows}`;
  assert.throws(() => f.db.exec(`INSERT INTO ${f.target} (id) VALUES ('')`), /CHECK constraint/);
  assert.throws(() => f.db.exec(`INSERT INTO ${f.target} (id, grant_id) VALUES ('test-orphan', 'test-missing')`), /FOREIGN KEY constraint/);
  assert.throws(() => f.db.exec(`INSERT INTO "${f.schema}".test_child VALUES ('test-missing')`), /FOREIGN KEY constraint/);
  f.db.prepare(`INSERT INTO ${f.target} (id, grant_id) VALUES (?, 'test-grant')`).run(row);
  f.db.prepare(`INSERT INTO "${f.schema}".test_child VALUES (?)`).run(row);
  assert.equal(f.db.prepare(`SELECT id_length FROM ${f.target} WHERE id = ?`).get(row).id_length, row.length);
}

/** Planning is refused with the expected diagnostic, and the database, its tracker and its constraints are untouched. */
export async function assertRefused(f, diagnostic, library) {
  const before = f.catalog();
  await assert.rejects(f.plan(library), diagnostic);
  assert.equal(f.catalog(), before);
  assert.equal(f.version(), 3);
  assertConstraintsHold(f);
}

/**
 * Apply the proven forward DDL to the disposable fixture: the marker stores and returns the configured ID
 * and the unrelated constraints hold. Then apply the inverse and read the original catalog back.
 */
export function assertForwardAndInverse(f, { forward, inverse }, column = markerColumn) {
  const before = f.catalog();
  f.db.exec(forward.join('\n'));
  assertConstraintsHold(f);
  f.db.prepare(`UPDATE ${f.target} SET "${column}" = ? WHERE id = 'test-first'`).run(indexId);
  assert.equal(f.db.prepare(`SELECT "${column}" AS marker FROM ${f.target} WHERE id = 'test-first'`).get().marker, indexId);
  f.db.prepare(`UPDATE ${f.target} SET "${column}" = NULL`).run();
  f.db.exec(inverse.join('\n'));
  assert.equal(f.catalog(), before);
  assert.equal(f.version(), 3);
}

const hasFts5 = (f) => Boolean(f.db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'").get());

/**
 * Add an FTS5 virtual table. Where this node:sqlite build lacks FTS5, record it and one of its shadow tables
 * in the catalog directly, as a SQLite build with FTS5 writes them, so the planner sees what such a database holds.
 */
export function addVirtualTable(f, name, using) {
  if (hasFts5(f)) {
    f.db.exec(`CREATE VIRTUAL TABLE ${name} USING ${using}`);
    return;
  }
  f.db.exec(`CREATE TABLE ${name}_data (id INTEGER PRIMARY KEY, block BLOB);
    PRAGMA writable_schema = ON;
    INSERT INTO sqlite_schema (type, name, tbl_name, rootpage, sql) VALUES ('table', '${name}', '${name}', 0, 'CREATE VIRTUAL TABLE ${name} USING ${using.replaceAll("'", "''")}');
    PRAGMA writable_schema = OFF;`);
}

export function removeVirtualTable(f, name) {
  if (hasFts5(f)) f.db.exec(`DROP TABLE ${name}`);
  else f.db.exec(`PRAGMA writable_schema = ON; DELETE FROM sqlite_schema WHERE name = '${name}'; PRAGMA writable_schema = OFF; DROP TABLE ${name}_data;`)
}

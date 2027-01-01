import { randomUUID } from 'node:crypto';
import type { TableSchema } from '@superfunctions/db';
import type { AdapterConfig } from '../index.js';
import { drizzleRegistryKey, sqlitePhysicalModel } from './adapter-helper.js';
import { assertPlacementId, OAUTH_TOKEN_MODEL, type PlacementIndexId } from './authfn-marker-schema.js';
import { foldSQLite, sqliteQuery, type SQLiteAuthFnTarget } from './authfn-v4-sqlite-target.js';
import { generateMigrationStatements, SQLITE_GUARD_PREFIX } from './generators.js';
import { introspectSQLite, quotePostgresIdentifier as quote, sqliteCatalog } from './introspection.js';
import {
  createMigrationPlan, diffTables, resolvePhysicalTableName, type MigrationPlan, type SQLiteApplyVerification, type TableDiff,
} from './schema-diff.js';

type Scratch = import('node:sqlite').DatabaseSync;
type CatalogObject = { schema: string; type: string; name: string; tbl_name: string; sql: string | null; repeated?: boolean };
type Location = { schema: string; name: string };

export interface SQLiteUpgradeLibrary {
  namespace: string;
  version: number;
  tables: TableSchema[];
  placementIndexId?: PlacementIndexId;
}

/** A SQLite AuthFn upgrade plan whose DDL and inverse were proven on a disposable copy of the catalog. */
export interface SQLiteAuthFnPlan {
  plan: MigrationPlan;
  /** Executable, database-qualified DDL that applies the plan. */
  forward: string[];
  /** DDL that restores the original catalog after forward, including replaced index definitions. */
  inverse: string[];
  /** The proven DDL and the catalog checks the generated migration evaluates inside its transaction. */
  verification: SQLiteApplyVerification;
}

const AUTHFN_MARKER_VERSION = 4;
/** The longest configured placement ID AuthFn supports; also the probe when none is configured. */
const SAMPLE_INDEX_ID = 'é'.repeat(255);
const qualified = ({ schema, name }: Location) => `${quote(schema)}.${quote(name)}`;
const describe = (object: Pick<CatalogObject, 'schema' | 'type' | 'name'>) => `${object.type} ${object.schema}.${object.name}`;
const isVirtual = ({ sql }: CatalogObject) => /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql ?? '');
const value = (row: Record<string, unknown> | undefined) => (row ? Object.values(row)[0] : undefined);
const sqliteString = (text: string) => "'" + text.replaceAll("'", "''") + "'";

/**
 * A query that returns, as one JSON text, the catalog entries of one database that the apply-time check compares:
 * in TEMP every entry but the migration's own guard; elsewhere the affected tables and everything on them, the
 * planned index names, every view and trigger, tables with a foreign key to an affected table, and any object
 * that could shadow a catalog pragma function.
 */
/**
 * No virtual table in the database names an affected table in its module arguments, compared with quote characters
 * removed and ASCII case folded as the planner does. The planner refuses one; this keeps one added later out.
 */
function noVirtualDependent(schema: string, tables: string[]): string {
  // The USING keyword stands between whitespace; a name such as using_tokens does not start the module arguments.
  const spaced = `replace(replace(replace(sql, char(10), ' '), char(13), ' '), char(9), ' ')`;
  const unquoted = `lower(replace(replace(replace(replace(replace(substr(${spaced}, instr(upper(${spaced}), ' USING ')), '"', ''), '''', ''), '\`', ''), '[', ''), ']', ''))`;
  const names = tables.map((name) => `instr(${unquoted}, ${sqliteString(foldSQLite(name.replace(/['"`\[\]]/g, '')))}) > 0`).join(' OR ');
  return `NOT EXISTS (SELECT 1 FROM ${sqliteCatalog(schema)} WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%' AND (${names}))`;
}

function catalogQuery(schema: string, tables: string[], indexes: string[]): string {
  const list = (names: string[]) => (names.length ? names.map(sqliteString).join(', ') : 'NULL');
  // TEMP keeps every entry but the guard tables themselves: a view, trigger or index named like a guard still counts.
  const scope = schema === 'temp'
    ? `NOT (type = 'table' AND name GLOB '${SQLITE_GUARD_PREFIX}*')`
    : `(tbl_name COLLATE NOCASE IN (${list(tables)}) OR name COLLATE NOCASE IN (${list(indexes)}) OR type IN ('view', 'trigger')` +
      ` OR name LIKE 'pragma\\_%' ESCAPE '\\' OR (type = 'table' AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(o.name, ${sqliteString(schema)})` +
      ` WHERE "table" COLLATE NOCASE IN (${list(tables)}))))`;
  return `(SELECT json_group_array(json_array(type, name, tbl_name, sql)) FROM (SELECT type, name, tbl_name, sql FROM ${sqliteCatalog(schema)} AS o` +
    ` WHERE name NOT GLOB 'sqlite_*' AND ${scope} ORDER BY type, name, tbl_name))`;
}

/** SQLite removes the database qualifier from the object name in catalog CREATE statements. */
function qualifiedDefinition(schema: string, definition: string): string {
  const prefix = /^CREATE\s+(?:(?:VIRTUAL\s+)?TABLE|(?:UNIQUE\s+)?INDEX|TRIGGER|VIEW)\s+/i.exec(definition)?.[0];
  if (!prefix) throw new Error(`unrecognized catalog definition ${JSON.stringify(definition.slice(0, 40))}`);
  return prefix + quote(schema) + '.' + definition.slice(prefix.length);
}

async function openScratch(): Promise<Scratch> {
  const builtin = await import('node:sqlite').catch(() => undefined);
  if (!builtin) throw new Error('Cannot verify the SQLite AuthFn upgrade without node:sqlite. Run the CLI with Node.js 22.13 or later and regenerate.');
  return new builtin.DatabaseSync(':memory:');
}

/** Every catalog entry of every database, ordered so that two copies of the same schema compare equal. */
function snapshot(db: Scratch, schemas: string[]): string {
  return JSON.stringify(schemas.map((schema) => db.prepare(
    `SELECT type, name, tbl_name, sql FROM ${sqliteCatalog(schema)} WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name`,
  ).all().map(Object.values)));
}

/** Within a savepoint on the copy, then undo whatever the body did. */
function probe<T>(db: Scratch, body: () => T): T {
  db.exec('SAVEPOINT authfn_probe');
  try {
    return body();
  } finally {
    db.exec('ROLLBACK TO authfn_probe; RELEASE authfn_probe');
  }
}

function catalogOf(db: Scratch, schemas: string[]): CatalogObject[] {
  return schemas.flatMap((schema) => db.prepare(`SELECT type, name, tbl_name, sql FROM ${sqliteCatalog(schema)}`)
    .all().map((row) => ({ schema, ...row }) as CatalogObject));
}

/** Rename a table or column on the copy to a fresh name and return the other objects SQLite rewrote. */
function dependents(db: Scratch, schemas: string[], rename: string, owner: Location): CatalogObject[] {
  const fresh = 'authfn_probe_' + randomUUID().replaceAll('-', '');
  return probe(db, () => {
    db.exec(`ALTER TABLE ${qualified(owner)} ${rename} TO ${quote(fresh)}`);
    return catalogOf(db, schemas).filter(({ sql }) => sql?.includes(fresh))
      .map((object) => ({ ...object, repeated: object.sql!.split(fresh).length > 2 }));
  });
}

/**
 * Check the marker column on the copy from SQLite's own metadata: nullable, writable, TEXT affinity,
 * a constant NULL default, able to store the configured ID, and with no schema object that depends on it.
 * Returns false when the column does not exist.
 */
function assertMarker(
  db: Scratch, schemas: string[], token: Location, marker: string, indexId: string, refuse: (reason: string) => never,
): boolean {
  const column = db.prepare('SELECT * FROM pragma_table_xinfo(?, ?) WHERE name = ? COLLATE NOCASE').get(token.name, token.schema, marker);
  if (!column) return false;
  const shape = 'expected a nullable, writable TEXT column with a NULL default';
  if (Number(column.hidden) !== 0 || Number(column.pk) !== 0 || Number(column.notnull) !== 0) refuse(shape);
  if (column.dflt_value != null) {
    // The trailing line break ends a -- comment inside the default.
    const check = `SELECT (${String(column.dflt_value)}\n) IS NULL`;
    // A function call could return NULL only when evaluated here.
    const calls = db.prepare(`EXPLAIN ${check}`).all().some(({ opcode }) => opcode === 'Function' || opcode === 'PureFunc');
    if (calls || value(db.prepare(check).get()) !== 1) refuse(shape);
  }
  // CREATE TABLE AS declares each column with the source column's affinity, as SQLite computes it.
  const stored = probe(db, () => {
    const copy = 'authfn_probe_' + randomUUID().replaceAll('-', '');
    db.exec(`CREATE TABLE temp.${quote(copy)} AS SELECT ${quote(String(column.name))} AS v FROM ${qualified(token)} WHERE 0`);
    const affinity = value(db.prepare(`SELECT type FROM pragma_table_xinfo(?, 'temp')`).get(copy));
    db.prepare(`INSERT INTO temp.${quote(copy)} (v) VALUES (?)`).run(indexId);
    const row = db.prepare(`SELECT v, typeof(v) AS kind FROM temp.${quote(copy)}`).get();
    return affinity === 'TEXT' && row?.kind === 'text' && row.v === indexId;
  });
  if (!stored) refuse(`${shape} that stores the configured placement index ID`);
  const index = db.prepare(`SELECT i.name FROM pragma_index_list(?, ?) AS i JOIN pragma_index_info(i.name, ?) AS c
    WHERE c.name = ? COLLATE NOCASE`).get(token.name, token.schema, token.schema, marker);
  if (index) refuse(`index ${token.schema}.${String(index.name)} depends on the marker`);
  const parent = db.prepare('SELECT "table" FROM pragma_foreign_key_list(?, ?) WHERE "from" = ? COLLATE NOCASE')
    .get(token.name, token.schema, marker);
  if (parent) refuse(`the marker has a foreign key to ${String(value(parent))}`);
  // SQLite rewrites every reference to a renamed column: CHECKs, generated columns, indexes, views, triggers, foreign keys.
  for (const object of dependents(db, schemas, `RENAME COLUMN ${quote(String(column.name))}`, token)) {
    const own = object.type === 'table' && object.schema === token.schema && object.name === token.name;
    if (!own || object.repeated) {
      refuse(own ? `a CHECK constraint or generated column of table ${token.schema}.${token.name} depends on the marker`
        : `${describe(object)} depends on the marker`);
    }
  }
  return true;
}

/**
 * Plan the SQLite AuthFn v4 upgrade of the target AUTH-85 resolved, and prove on a disposable in-memory
 * copy of the catalog that the forward DDL leaves a compatible retirement marker, breaks no dependent
 * object or incoming foreign key, and that the inverse DDL restores the original catalog exactly.
 * Never changes the connected database. Throws, naming the object, when the schema is not provably safe.
 */
export async function planSQLiteAuthFnUpgrade(
  connection: unknown, adapter: AdapterConfig, library: SQLiteUpgradeLibrary, target: SQLiteAuthFnTarget,
): Promise<SQLiteAuthFnPlan> {
  const token = target.token;
  if (!token || target.version === 0 || target.version >= AUTHFN_MARKER_VERSION || library.version < AUTHFN_MARKER_VERSION) {
    throw new Error(`The SQLite AuthFn v4 planner needs a resolved token table and an upgrade that crosses v4 (${library.namespace}: v${target.version} to v${library.version}).`);
  }
  const marker = token.marker;
  const refuse = (reason: string): never => {
    throw new Error(`Cannot verify the SQLite AuthFn upgrade of ${library.namespace} at ${token.schema}.${token.name}.${marker}: ${reason}. ` +
      'Correct the SQLite schema and regenerate.');
  };
  assertPlacementId(library.placementIndexId, refuse);
  const indexId = typeof library.placementIndexId === 'string' ? library.placementIndexId : SAMPLE_INDEX_ID;
  const declared = library.tables.find(({ modelName }) => modelName === OAUTH_TOKEN_MODEL)
    ?? refuse(`the library schema does not declare ${OAUTH_TOKEN_MODEL}`);

  const query = sqliteQuery(connection);
  const databases: Array<{ seq: number; name: string; file: string }> = await query('PRAGMA database_list');
  // Copy order: persistent databases first, then TEMP, whose objects may refer to any of them.
  const schemas = ['main', ...databases.filter(({ seq }) => Number(seq) > 1).sort((a, b) => Number(a.seq) - Number(b.seq))
    .map(({ name }) => name), 'temp'];
  const relations: Array<{ schema: string; name: string; type: string }> = await query('PRAGMA table_list');
  const live: CatalogObject[] = [];
  for (const schema of schemas) {
    const rows: CatalogObject[] = await query(`SELECT type, name, tbl_name, sql FROM ${sqliteCatalog(schema)} ORDER BY rowid`); // NOSONAR S9382: Read catalogs on the shared connection in order.
    live.push(...rows.map((row) => ({ ...row, schema })));
  }
  const kind = (object: CatalogObject) =>
    relations.find((relation) => relation.schema === object.schema && relation.name === object.name)?.type;

  // Every library table lives beside the token table; no other database may hold an object of the same name.
  const tables = library.tables.map((table) => {
    let model;
    try {
      model = sqlitePhysicalModel(adapter, table.modelName);
    } catch (error) {
      return refuse((error as Error).message.replace(/\.?\s*$/, ''));
    }
    if (adapter.type === 'prisma' && !model) refuse(`the Prisma client has no delegate mapped for ${table.modelName}`);
    // With stated namespace settings an absent key means the runtime has no table, so never assume a conventional one.
    if (adapter.type === 'drizzle' && adapter.drizzle?.namespace && !model) {
      refuse(`the Drizzle registry (adapter.drizzle.schema) has no ${drizzleRegistryKey(adapter.drizzle, table.modelName)} key`);
    }
    // Drizzle's runtime casing option can rename a column whose name it infers from the key.
    const inferred = Object.entries(table.fields).find(([key, field]) => model?.inferred?.has(key) || model?.inferred?.has(field.fieldName ?? key));
    if (inferred) refuse(`the Drizzle column ${inferred[0]} of ${table.modelName} infers its name from the key; give it an explicit column name`);
    const name = table === declared ? token.name : model?.table ?? resolvePhysicalTableName(library.namespace, table.modelName);
    const fields = Object.fromEntries(Object.entries(table.fields).map(([key, field]) => {
      const physical = field.fieldName ?? key;
      return [key, { ...field, fieldName: model?.columns.get(key) ?? model?.columns.get(physical) ?? physical }];
    }));
    return { schema: token.schema, name, table: { ...table, fields } as TableSchema };
  });
  const names = tables.map(({ name }) => foldSQLite(name));
  if (new Set(names).size !== names.length) refuse('more than one model resolves to the same SQLite table');
  for (const { name } of tables) {
    const other = live.find((object) => foldSQLite(object.name) === foldSQLite(name) &&
      (object.schema !== token.schema || object.type !== 'table'));
    if (other) refuse(`table name ${name} is occupied by ${describe(other)}`);
  }
  const tokenTable = tables.find(({ table }) => table.modelName === OAUTH_TOKEN_MODEL)!.table;
  const plannedMarker = Object.values(tokenTable.fields).find(({ fieldName }) => foldSQLite(fieldName!) === foldSQLite(marker));
  if (plannedMarker && (plannedMarker.type !== 'string' || plannedMarker.required || plannedMarker.unique ||
      plannedMarker.defaultValue != null || plannedMarker.references)) {
    refuse('the planned marker must be a nullable string field with a NULL default and no constraints');
  }

  const scratch = await openScratch();
  try {
    const skipped = new Set<CatalogObject>();
    for (const schema of schemas) {
      if (schema !== 'main' && schema !== 'temp') scratch.exec(`ATTACH DATABASE ':memory:' AS ${quote(schema)}`);
      for (const object of live.filter((entry) => entry.schema === schema)) {
        // Internal tables, automatic indexes and virtual-table shadow tables are created by SQLite itself.
        if (!object.sql || object.name.startsWith('sqlite_') || kind(object) === 'shadow') continue;
        try {
          scratch.exec(qualifiedDefinition(schema, object.sql));
        } catch (error) {
          // A module this Node.js build lacks: the virtual table cannot be a target, and the rules below check what it names.
          if (!isVirtual(object) || !/^no such module: /i.test((error as Error).message)) throw error;
          skipped.add(object);
        }
      }
    }
    const comparable = (objects: CatalogObject[]) => JSON.stringify(objects
      .filter((object) => !object.name.startsWith('sqlite_') && !skipped.has(object) && kind(object) !== 'shadow' &&
        ![...skipped].some((virtual) => object.schema === virtual.schema && object.tbl_name === virtual.name))
      .map(({ schema, type, name, tbl_name, sql }) => [schema, type, name, tbl_name, sql]).sort());
    if (comparable(live) !== comparable(catalogOf(scratch, schemas))) refuse('cannot reproduce the catalog on a disposable copy');

    const current = await introspectSQLite({ all: async (sql: string, params: unknown[] = []) => scratch.prepare(sql).all(...params as []) },
      undefined, token.schema);
    const diffs: TableDiff[] = [];
    const claims = new Map<string, string>();
    for (const { schema, name, table } of tables) {
      const existing = current.find((entry) => foldSQLite(entry.name) === foldSQLite(name));
      // SQLite names are case-insensitive: compare with the spelling the library uses.
      const columns = new Map(Object.values(table.fields).map(({ fieldName }) => [foldSQLite(fieldName!), fieldName!]));
      const indexes = new Map(table.indexes?.map(({ name }) => [foldSQLite(name), name]));
      const match = (column: string) => column == null ? column : columns.get(foldSQLite(column)) ?? column;
      const normalized = existing && {
        ...existing, name,
        columns: existing.columns.map((column) => ({ ...column, columnName: match(column.columnName) })),
        indexes: existing.indexes.map((index) => ({
          ...index, name: indexes.get(foldSQLite(index.name)) ?? index.name, columns: index.columns.map(match),
          // A partial index differs from the full index the library requires.
          ...(index.sqlitePartial ? { indexType: 'partial' } : {}),
        })),
      };
      const [diff] = diffTables([table], normalized ? [normalized] : [], library.namespace, { physicalTables: new Map([[name, table]]) });
      if (!diff) continue;
      diff.tableSchema = schema;
      diffs.push(diff);
      // SQLite renders only additive column changes; anything else would be left behind as a comment.
      // SQLite renders no column change, so a nullability mismatch would be left behind as a comment. Type names are only
      // affinity spellings in SQLite (Prisma writes DATETIME and BOOLEAN), so they are not compared. The marker is checked below.
      const change = diff.columnChanges?.find(({ column, change }) => (table !== tokenTable || foldSQLite(column) !== foldSQLite(marker)) &&
        (/changed to NULLABLE/.test(change) || (/changed to NOT NULL/.test(change) &&
          !existing!.columns.find(({ columnName }) => columnName === column)?.isPrimaryKey)));
      if (change) refuse(`column ${schema}.${name}.${change.column} differs from the library schema in nullability (${change.change})`);
      // The copy holds no rows, so refuse what only fails against existing data, or check the live rows.
      for (const column of diff.action === 'alter' ? diff.missingColumns ?? [] : []) {
        const field = Object.values(table.fields).find(({ fieldName }) => fieldName === column);
        if (field?.required || field?.defaultValue != null) {
          refuse(`planned column ${schema}.${name}.${column} is required or has a default, which SQLite cannot add to existing rows here`);
        }
      }
      for (const index of diff.action === 'alter' ? [...diff.missingIndexes ?? [], ...(diff.changedIndexes ?? []).map(({ name, required }) => ({ name, ...required }))] : []) {
        if (!index.unique || index.columns.some((column) => !existing!.columns.some(({ columnName }) => foldSQLite(columnName) === foldSQLite(column)))) continue;
        const keys = index.columns.map(quote);
        const duplicate = await query(`SELECT 1 FROM ${qualified({ schema, name })} WHERE ${keys.map((key) => `${key} IS NOT NULL`).join(' AND ')} ` + // NOSONAR S9382: Read the shared connection in order.
          `GROUP BY ${keys.join(', ')} HAVING count(*) > 1 LIMIT 1`);
        if (duplicate.length) refuse(`existing rows of ${schema}.${name} hold duplicate keys for the planned unique index ${index.name}`);
      }
      const planned = diff.action === 'create'
        ? (table.indexes ?? []).map((index) => ({ name: index.name, columns: index.fields.map((field) => table.fields[field]?.fieldName ?? field) }))
        : [...diff.missingIndexes ?? [], ...(diff.changedIndexes ?? []).map(({ name, required }) => ({ name, ...required }))];
      for (const index of planned) {
        const key = foldSQLite(index.name);
        if (claims.has(key)) refuse(`index name ${index.name} is planned twice`);
        claims.set(key, name);
        if (table === tokenTable && index.columns.some((column) => foldSQLite(column) === foldSQLite(marker))) {
          refuse(`planned index ${schema}.${index.name} would depend on the marker`);
        }
        const changed = diff.changedIndexes?.find((entry) => entry.name === index.name);
        for (const object of live.filter((entry) => foldSQLite(entry.name) === key)) {
          const replaced = changed && object.type === 'index' && object.schema === schema &&
            foldSQLite(object.tbl_name) === foldSQLite(name) && object.sql;
          if (!replaced) refuse(`index name ${index.name} is occupied by ${describe(object)}`);
          changed!.current.sqliteDefinition = qualifiedDefinition(schema, object.sql!) + ';';
        }
        if (changed && !changed.current.sqliteDefinition) refuse(`cannot read the original definition of index ${schema}.${index.name}`);
      }
    }
    const plan = createMigrationPlan(library.namespace, target.version, library.version, diffs);
    const changedNames = diffs.map(({ tableName }) => tableName);
    const widened = diffs.filter(({ action, missingColumns }) => action === 'alter' && missingColumns?.length).map(({ tableName }) => tableName);
    const affected = [token.name, target.tracker.name, ...changedNames].map(foldSQLite);
    const identifiers = [...changedNames, ...claims.keys(), ...diffs.flatMap(({ missingColumns }) => missingColumns ?? [])];
    if (identifiers.some((identifier) => identifier.includes('\0'))) refuse('a planned identifier contains U+0000');

    // Triggers on a table the upgrade changes or writes would run inside it; the catalog cannot prove them safe.
    const trigger = live.find(({ type, tbl_name }) => type === 'trigger' && affected.includes(foldSQLite(tbl_name)));
    if (trigger) refuse(`${describe(trigger)} is on the affected table ${trigger.tbl_name}`);
    // A virtual table names its source tables only in module arguments, which SQLite does not rewrite.
    // Module arguments quote names in several ways; compare with every quote character removed from both sides, conservatively.
    const unquoted = (text: string) => foldSQLite(text.replace(/['"`\[\]]/g, ''));
    const virtual = live.find((object) => isVirtual(object) && [...changedNames, token.name, target.tracker.name]
      .some((name) => unquoted(object.sql!.slice(object.sql!.search(/\busing\b/i))).includes(unquoted(name))));
    if (virtual) refuse(`virtual table ${virtual.schema}.${virtual.name} depends on an affected table`);

    const viewColumns = () => new Map(catalogOf(scratch, schemas).filter(({ type }) => type === 'view').map((view) => {
      try {
        // The column pragma reports a declared column list even when the view no longer compiles.
        scratch.prepare(`SELECT * FROM ${qualified(view)}`);
        return [JSON.stringify([view.schema, view.name]), JSON.stringify(scratch.prepare('SELECT name FROM pragma_table_xinfo(?, ?)')
          .all(view.name, view.schema).map(({ name }) => name))];
      } catch (error) {
        return [JSON.stringify([view.schema, view.name]), `error: ${(error as Error).message}`];
      }
    }));
    const original = snapshot(scratch, schemas);
    const views = viewColumns();
    const children = () => catalogOf(scratch, [token.schema]).filter(({ type }) => type === 'table').filter((child) => scratch
      .prepare('SELECT 1 FROM pragma_foreign_key_list(?, ?) WHERE "table" COLLATE NOCASE IN (SELECT value FROM json_each(?))')
      .get(child.name, child.schema, JSON.stringify(changedNames)));
    const foreignKeyValid = (child: CatalogObject) => {
      try {
        scratch.prepare(`PRAGMA ${quote(child.schema)}.foreign_key_check(${quote(child.name)})`).all();
        return true;
      } catch {
        return false;
      }
    };
    const invalidChild = children().find((child) => !foreignKeyValid(child));
    if (invalidChild) refuse(`the incoming foreign key on ${invalidChild.schema}.${invalidChild.name} already has no unique parent key`);
    const existed = assertMarker(scratch, schemas, token, marker, indexId, refuse);
    if (!existed && !plannedMarker) refuse('the library token schema declares no retirement marker field');

    const forward = generateMigrationStatements(plan, tables.map(({ table }) => table), 'sqlite')
      .filter((statement) => statement && !statement.startsWith('--'));
    for (const statement of forward) {
      try {
        scratch.exec(statement);
      } catch (error) {
        refuse(`the planned DDL fails on a disposable copy (${(error as Error).message}): ${statement}`);
      }
    }
    if (!assertMarker(scratch, schemas, token, marker, indexId, refuse)) refuse('the planned DDL does not add the marker');
    // A view over an affected table must keep its columns: SELECT * gains the marker, and an explicit column list breaks.
    for (const [key, before] of viewColumns()) {
      const [schema, view] = JSON.parse(key);
      if (views.get(key) !== before) refuse(`view ${schema}.${view} depends on an affected table`);
    }
    // Triggers that read or write the token table, the tracker or a changed table; views that NATURAL JOIN a table gaining columns.
    const probed = [token, { schema: target.tracker.schema, name: target.tracker.name },
      ...changedNames.filter((name) => foldSQLite(name) !== foldSQLite(token.name)).map((name) => ({ schema: token.schema, name }))];
    for (const location of probed) {
      for (const object of dependents(scratch, schemas, 'RENAME', location)) {
        // NATURAL and USING joins, and wildcard subqueries, can bind a new column by name without SQLite rewriting it on rename.
        const implicit = (sql: string) => /\b(?:NATURAL|USING)\b/i.test(sql) || sql.replace(/\bcount\s*\(\s*\*\s*\)/gi, '').includes('*');
        const natural = object.type === 'view' && widened.includes(location.name) && implicit(object.sql ?? '');
        if (object.type === 'trigger' || natural) refuse(`${describe(object)} depends on the affected table ${location.schema}.${location.name}`);
      }
    }
    // An added column can capture an unqualified name in a view or trigger (a correlated subquery, for example).
    for (const diff of diffs.filter(({ action }) => action === 'alter')) {
      for (const column of diff.missingColumns ?? []) {
        const owner = { schema: token.schema, name: diff.tableName };
        for (const object of dependents(scratch, schemas, `RENAME COLUMN ${quote(column)}`, owner)) {
          const own = object.type === 'table' && object.schema === owner.schema && object.name === owner.name && !object.repeated;
          const planned = object.type === 'index' && object.schema === owner.schema && claims.has(foldSQLite(object.name));
          if (!own && !planned) refuse(`${describe(object)} binds the added column ${owner.schema}.${owner.name}.${column}`);
        }
      }
    }
    // An index replacement must leave every incoming foreign key a unique parent key.
    const orphaned = children().find((child) => !foreignKeyValid(child));
    if (orphaned) refuse(`the planned DDL would leave the incoming foreign key on ${orphaned.schema}.${orphaned.name} without a unique parent key`);

    // The catalog the generated migration compares inside its transaction, before forward, after it and after the inverse.
    const tracker = target.tracker;
    const scoped = [...new Set([token.schema, tracker.schema])].map((schema) => {
      const tables = [...schema === token.schema ? [token.name, ...changedNames] : [], ...schema === tracker.schema ? [tracker.name] : []];
      return { schema, query: catalogQuery(schema, tables, schema === token.schema ? [...claims.keys()] : []) };
    });
    const catalogs = [...scoped, { schema: 'temp', query: catalogQuery('temp', [], []) }]
      .map(({ query: select }) => ({ select, after: String(value(scratch.prepare(`SELECT ${select}`).get())) }));
    const inverse = inverseStatements(plan);
    for (const statement of inverse) scratch.exec(statement);
    if (snapshot(scratch, schemas) !== original) refuse('the inverse DDL does not restore the original catalog');
    const reverted = catalogs.map(({ select }) => String(value(scratch.prepare(`SELECT ${select}`).get())));
    const before: string[] = [];
    for (const [index, { select }] of catalogs.entries()) {
      const read = String(value((await query(`SELECT ${select}`))[0])); // NOSONAR S9382: Read the shared connection in order.
      if (read !== reverted[index]) refuse('cannot reproduce the catalog the migration checks on a disposable copy');
      before.push(read);
    }

    // Unqualified names resolve in TEMP, then main, then attachments in order: an object of the same name created in an
    // earlier database, or an attachment reordered or detached, would make the runtime read another table.
    const affectedNames = [token.name, tracker.name, ...changedNames];
    // The TEMP comparison leaves out tables named like the migration's guard, so no affected table may be named so.
    const guarded = affectedNames.find((name) => foldSQLite(name).startsWith(SQLITE_GUARD_PREFIX));
    if (guarded) refuse(`table name ${guarded} is reserved for the migration's own check table`);
    // The apply-time checks read catalog text with line breaks and tabs folded to spaces.
    const controlled = affectedNames.find((name) => /[\u0000-\u001f\u007f]/.test(name));
    if (controlled) refuse(`table name ${JSON.stringify(controlled)} contains a control character`);
    const lookups = [...scoped.map(({ schema }) => schema), 'temp'].map((schema) => noVirtualDependent(schema, affectedNames));
    for (const { schema } of scoped.filter(({ schema }) => schema !== 'main')) {
      const seq = Number(databases.find(({ name }) => name === schema)?.seq);
      const earlier = databases.filter((database) => Number(database.seq) !== 1 && Number(database.seq) < seq)
        .sort((a, b) => Number(a.seq) - Number(b.seq)).map(({ name }) => name);
      lookups.push(`(SELECT json_group_array(name) FROM (SELECT name FROM pragma_database_list WHERE seq <> 1 AND seq <= ` +
        `(SELECT seq FROM pragma_database_list WHERE name = ${sqliteString(schema)}) ORDER BY seq)) = ${sqliteString(JSON.stringify([...earlier, schema]))}`,
      `EXISTS (SELECT 1 FROM pragma_database_list WHERE name = ${sqliteString(schema)} AND file <> '')`);
      const names = [...schema === token.schema ? [token.name, ...changedNames] : [], ...schema === tracker.schema ? [tracker.name] : []];
      for (const database of earlier) {
        for (const name of names) {
          // A qualified reference, such as a Kysely tracker, already reads past an object of the same name.
          if (live.some((object) => object.schema === database && (object.type === 'table' || object.type === 'view') &&
            foldSQLite(object.name) === foldSQLite(name))) continue;
          lookups.push(`NOT EXISTS (SELECT 1 FROM ${sqliteCatalog(database)} WHERE type IN ('table', 'view') AND name = ${sqliteString(name)} COLLATE NOCASE)`);
        }
      }
    }
    const predicate = (values: string[]) =>
      [...lookups, ...catalogs.map(({ select }, index) => `${select} = ${sqliteString(values[index])}`)].join(' AND ');
    const verification: SQLiteApplyVerification = {
      forward, inverse, before: predicate(before), after: predicate(catalogs.map(({ after }) => after)), reverted: predicate(reverted),
      tracker: { schema: tracker.schema, table: tracker.name, namespace: tracker.namespace, version: tracker.version,
        ...(tracker.timestamp ? { timestamp: tracker.timestamp } : {}) },
      affectedTables: [...new Set(affected)],
      indexes: [...claims.keys()],
      children: [...new Set(catalogOf(scratch, [...new Set([token.schema, tracker.schema])]).filter(({ type }) => type === 'table')
        .filter((child) => scratch.prepare('SELECT 1 FROM pragma_foreign_key_list(?, ?) WHERE "table" COLLATE NOCASE IN (SELECT value FROM json_each(?))')
          .get(child.name, child.schema, JSON.stringify(affectedNames)))
        .map(({ name }) => foldSQLite(name)))],
    };
    // The check the migration starts with must hold now, or the migration could never apply.
    if (Number(value((await query(`SELECT (${verification.before}) AS ok`))[0])) !== 1) { // NOSONAR S9382: Read the shared connection in order.
      refuse('the catalog check the migration runs before its DDL does not hold on the connected database');
    }
    plan.sqliteVerification = verification;
    return { plan, forward, inverse, verification };
  } catch (error) {
    if ((error as Error).message.startsWith('Cannot verify the SQLite AuthFn upgrade')) throw error;
    return refuse((error as Error).message);
  } finally {
    scratch.close();
  }
}

/** The planned diff runs DDL: a create, or an alter that adds columns or indexes. Other changes are rendered as comments. */
const executable = ({ action, missingColumns, missingIndexes, changedIndexes }: TableDiff) =>
  action === 'create' || (action === 'alter' && Boolean(missingColumns?.length || missingIndexes?.length || changedIndexes?.length));

type SQLitePendingMigration = { plan: MigrationPlan; tables: TableSchema[] };

/** Every index created or replaced by this diff; a created table brings its schema's indexes. */
function plannedIndexNames({ plan, tables }: SQLitePendingMigration, diff: TableDiff): string[] {
  if (diff.action === 'alter') return [...diff.missingIndexes ?? [], ...diff.changedIndexes ?? []].map(({ name }) => name);
  const schema = diff.requiredTable ?? tables.find(({ modelName }) =>
    modelName === diff.tableName || resolvePhysicalTableName(plan.namespace, modelName) === diff.tableName);
  return (schema?.indexes ?? []).map(({ name }) => name);
}

export async function assertSQLiteFreshAuthFnClaims(
  db: unknown, migrations: SQLitePendingMigration[], freshAuth: ReadonlySet<MigrationPlan>,
  allowCaseOnlyCreates = false,
): Promise<void> {
  if (!freshAuth.size) return;
  const catalog: Array<Pick<CatalogObject, 'name' | 'type' | 'tbl_name'>> = await sqliteQuery(db)(
    "SELECT name, type, tbl_name FROM main.sqlite_schema WHERE type IN ('table', 'index', 'view')",
  );
  const live = new Map(catalog.map((object) => [foldSQLite(object.name), object]));
  const plannedTables = migrations.flatMap(({ plan, tables }) =>
    tables.map(({ modelName }) => foldSQLite(resolvePhysicalTableName(plan.namespace, modelName))));
  const claims = new Map<string, { plan: MigrationPlan; table: string }>();
  for (const migration of migrations) {
    const { plan } = migration;
    const fresh = freshAuth.has(plan);
    for (const diff of plan.changes.filter(executable)) {
      const liveTable = live.get(foldSQLite(diff.tableName));
      const caseOnlyCreate = allowCaseOnlyCreates && diff.action === 'create' &&
        liveTable?.type === 'table' && liveTable.name !== diff.tableName &&
        plannedTables.filter((name) => name === foldSQLite(liveTable.name)).length === 1;
      const indexes = plannedIndexNames(migration, diff).map((name) => ({ name, type: 'index' }));
      if (fresh && caseOnlyCreate) {
        const schema = diff.requiredTable ?? migration.tables.find(({ modelName }) =>
          modelName === diff.tableName || resolvePhysicalTableName(plan.namespace, modelName) === diff.tableName);
        const actual = (await introspectSQLite(db, liveTable.name, 'main')).find(({ name }) => name === liveTable.name);
        const columns = new Set(actual?.columns.map(({ columnName }) => foldSQLite(columnName)));
        const missing = Object.entries(schema?.fields ?? {})
          .map(([field, definition]) => definition.fieldName ?? field)
          .filter((name) => !columns.has(foldSQLite(name)));
        if (missing.length) {
          const label = missing.length === 1 ? 'column' : 'columns';
          throw new Error(`Table ${liveTable.name} is missing ${label} ${missing.join(', ')}. The AuthFn version is not recorded.`);
        }
        for (const { name, fields, unique = false } of schema?.indexes ?? []) {
          const index = actual?.indexes.find((index) => foldSQLite(index.name) === foldSQLite(name));
          const columns = fields.map((field) => schema?.fields[field]?.fieldName ?? field);
          if (index && (index.sqlitePartial || index.isUnique !== unique || index.columns.length !== columns.length ||
            index.columns.some((column, i) => column == null || foldSQLite(column) !== foldSQLite(columns[i])))) {
            throw new Error(`Index ${index.name} on ${liveTable.name} must be ${unique ? 'unique' : 'non-unique'} on (${columns.join(', ')}) ` +
              'with no WHERE clause. The AuthFn version is not recorded.');
          }
        }
      }
      const objects = diff.action === 'create' ? [{ name: diff.tableName, type: 'table' }, ...indexes] : indexes;
      for (const { name, type } of objects) {
        const key = foldSQLite(name);
        const previous = claims.get(key);
        if (previous && (fresh || freshAuth.has(previous.plan))) {
          throw new Error(`Cannot plan the SQLite migration: ${type} ${name} for ${plan.namespace}.${diff.tableName} conflicts with ` +
            `a pending claim from ${previous.plan.namespace}.${previous.table}. Use distinct table and index names in the database.`);
        }
        const existing = live.get(key);
        if (fresh && existing && ((diff.action === 'create' && !caseOnlyCreate) || existing.type !== type ||
          foldSQLite(existing.tbl_name) !== foldSQLite(diff.tableName))) {
          throw new Error(`Cannot plan the fresh SQLite AuthFn install: ${type} ${name} for ${plan.namespace}.${diff.tableName} conflicts with ` +
            `the existing ${existing.type} ${existing.name} on ${existing.tbl_name}. Use distinct table and index names in the database.`);
        }
        claims.set(key, { plan, table: diff.tableName });
      }
    }
  }
}

/**
 * Refuse a batch in which another pending migration writes the tracker row of a verified SQLite AuthFn upgrade,
 * creates or alters one of its tables or a table with a foreign key to one, or creates an index with a name the
 * upgrade creates (SQLite index names are unique per database). DDL left as comments changes nothing.
 */
export function assertSQLiteVerifiedSiblings(migrations: SQLitePendingMigration[]): void {
  // SQLite's NOCASE folds ASCII letters, RTRIM ignores trailing spaces and numeric affinity compares numbers;
  // refuse whatever any of them would match.
  // Only decimal literals convert under numeric affinity; words such as Infinity, hex and binary stay text.
  const key = (namespace: string) => {
    const text = namespace.trim();
    return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text) ? `number:${Number(text)}` : foldSQLite(namespace).trimEnd();
  };
  for (const { plan } of migrations) {
    const verification = plan.sqliteVerification;
    if (!verification) continue;
    const refuse = (sibling: MigrationPlan, reason: string): never => {
      throw new Error(`Cannot verify the SQLite AuthFn upgrade of ${plan.namespace}: the pending migration of ${sibling.namespace} ${reason}. ` +
        'Generate the libraries separately.');
    };
    for (const migration of migrations) {
      const sibling = migration.plan;
      if (sibling === plan) continue;
      if (key(sibling.namespace) === key(plan.namespace)) refuse(sibling, 'writes the same tracker row');
      const tables = new Set([...verification.affectedTables, ...verification.children]);
      const overlap = sibling.changes.find((diff) => executable(diff) && tables.has(foldSQLite(diff.tableName)));
      if (overlap) refuse(sibling, `also changes ${overlap.tableName}`);
      // Tables and indexes share one name space in a SQLite database.
      const indexes = sibling.changes.filter(executable).flatMap((diff) => plannedIndexNames(migration, diff)).map(foldSQLite);
      const index = indexes.find((name) => verification.indexes.includes(name) || tables.has(name));
      if (index) refuse(sibling, `also creates index ${index}`);
      const table = sibling.changes.find(({ action, tableName }) => action === 'create' && verification.indexes.includes(foldSQLite(tableName)));
      if (table) refuse(sibling, `creates table ${table.tableName}, which has the name of a planned index`);
    }
  }
}

/** Undo the plan in reverse: drop what it created, then restore the indexes it replaced from their catalog definitions. */
function inverseStatements(plan: MigrationPlan): string[] {
  return [...plan.changes].reverse().flatMap((diff) => {
    const table = qualified({ schema: diff.tableSchema!, name: diff.tableName });
    if (diff.action === 'create') return [`DROP TABLE ${table};`];
    if (diff.action !== 'alter') return [];
    const replaced = diff.changedIndexes ?? [];
    return [
      ...[...diff.missingIndexes ?? [], ...replaced].map(({ name }) => `DROP INDEX ${qualified({ schema: diff.tableSchema!, name })};`),
      ...[...diff.missingColumns ?? []].reverse().map((column) => `ALTER TABLE ${table} DROP COLUMN ${quote(column)};`),
      ...replaced.map(({ current }) => current.sqliteDefinition!),
    ];
  });
}

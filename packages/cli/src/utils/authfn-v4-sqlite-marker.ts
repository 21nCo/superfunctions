import { randomUUID } from 'node:crypto';
import type { TableSchema } from '@superfunctions/db';
import type { AdapterConfig } from '../index.js';
import { sqlitePhysicalModel } from './adapter-helper.js';
import { assertPlacementId, OAUTH_MARKER_COLUMN, OAUTH_TOKEN_MODEL, type PlacementIndexId } from './authfn-marker-schema.js';
import { generateMigrationStatements, sqliteUndoStatements } from './generators.js';
import { introspectSQLite, quotePostgresIdentifier as quote, sqliteCatalog, sqliteQuery } from './introspection.js';
import { createMigrationPlan, diffTables, resolvePhysicalTableName, type MigrationPlan } from './schema-diff.js';

type SQLiteObject = { type: string; name: string; tbl_name: string; sql: string | null };
type SQLiteLocation = { schema: string; name: string };
type SQLiteUpgrade = { namespace: string; version: number; tables: TableSchema[]; placementIndexId?: PlacementIndexId };
export const foldSQLite = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const sqliteString = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const qualifiedSQLite = ({ schema, name }: SQLiteLocation) => `${quote(schema)}.${quote(name)}`;

/** SQLite removes the database qualifier from the name in catalog CREATE statements. */
function qualifiedSQLiteDefinition(schema: string, definition: string): string {
  const prefix = /^CREATE\s+(?:(?:VIRTUAL\s+)?TABLE|(?:UNIQUE\s+)?INDEX|TRIGGER|VIEW)\s+/i.exec(definition)?.[0];
  if (!prefix) throw new Error('Unrecognized SQLite catalog definition');
  return prefix + quote(schema) + '.' + definition.slice(prefix.length);
}

async function openSQLiteSchemaCopy(): Promise<import('node:sqlite').DatabaseSync> {
  const builtin = await import('node:sqlite').catch(() => undefined);
  if (!builtin) throw new Error('Cannot verify the SQLite AuthFn upgrade without node:sqlite. Run the CLI with Node.js 22.13 or later and regenerate.');
  return new builtin.DatabaseSync(':memory:');
}

function sqliteSnapshot(schema: string, tables: string[], indexes: string[] = []): string {
  const names = (names: string[]) => names.map(sqliteString).join(', ');
  const database = sqliteString(schema);
  return `SELECT json_group_array(json_array(type, name, tbl_name, sql)) FROM (
    SELECT o.* FROM ${sqliteCatalog(schema)} AS o
    WHERE tbl_name COLLATE NOCASE IN (${names(tables)}) OR name COLLATE NOCASE IN (${names(indexes)})
      OR type IN ('view', 'trigger')
      OR (type = 'table' AND EXISTS (
        SELECT 1 FROM pragma_foreign_key_list(o.name, ${database}) WHERE "table" COLLATE NOCASE IN (${names(tables)})
      ))
    ORDER BY type, name, tbl_name
  )`;
}

function assertSQLiteMarker(db: import('node:sqlite').DatabaseSync, target: SQLiteLocation, marker: string, probe: string) {
  const column = db.prepare('SELECT * FROM pragma_table_xinfo(?, ?) WHERE name = ? COLLATE NOCASE')
    .get(target.name, target.schema, marker);
  const defaultSQL = column?.dflt_value == null ? undefined : `SELECT (${column.dflt_value}\n) IS NULL AS ok`;
  // A function call could produce NULL only at verification time.
  if (!column || column.hidden || column.pk || column.notnull || /int/i.test(String(column.type)) ||
      !/text|clob|char/i.test(String(column.type)) || (defaultSQL &&
        (db.prepare(`EXPLAIN ${defaultSQL}`).all().some(({ opcode }) => opcode === 'Function' || opcode === 'PureFunc') ||
          db.prepare(defaultSQL).get()?.ok !== 1))) {
    throw new Error('expected a nullable, writable text column with a NULL default');
  }
  // Implicit constraints need catalog inspection because the rename probe only sees SQL text.
  const index = db.prepare(`SELECT i.name FROM pragma_index_list(?, ?) AS i
    JOIN pragma_index_info(i.name, ?) AS c WHERE c.name = ? COLLATE NOCASE`)
    .get(target.name, target.schema, target.schema, marker);
  if (index) throw new Error(`dependent or unresolved schema object index ${index.name}`);
  const foreignKey = db.prepare('SELECT "table" AS parent FROM pragma_foreign_key_list(?, ?) WHERE "from" = ? COLLATE NOCASE')
    .get(target.name, target.schema, marker);
  if (foreignKey) throw new Error(`dependent foreign key referencing ${foreignKey.parent}`);
  // Let SQLite resolve identifiers in CHECKs, generated expressions, and other schema SQL.
  // A fresh identifier should appear exactly once in the rewritten catalog, in the declaration.
  db.exec('SAVEPOINT authfn_marker_probe');
  try {
    db.exec(`ALTER TABLE ${qualifiedSQLite(target)} RENAME COLUMN ${quote(marker)} TO ${quote(probe)}`);
    const definitions = db.prepare(`SELECT type, name, sql FROM ${sqliteCatalog(target.schema)} WHERE instr(sql, ?) > 0`).all(probe);
    const dependent = definitions.find(({ type, name, sql }) =>
      type !== 'table' || name !== target.name || String(sql).split(probe).length !== 2);
    if (definitions.length === 0 || dependent) {
      throw new Error(`dependent or unresolved schema object ${dependent?.type ?? 'table'} ${dependent?.name ?? target.name}`);
    }
  } finally {
    db.exec('ROLLBACK TO authfn_marker_probe; RELEASE authfn_marker_probe');
  }
}

/** Plan and prove the actual SQLite DDL without changing the connected database. */
export async function planSQLiteAuthFnUpgrade(
  connection: unknown, adapter: AdapterConfig, library: SQLiteUpgrade, fromVersion: number,
): Promise<MigrationPlan | undefined> {
  if (fromVersion === 0 || fromVersion >= library.version) return undefined;
  const query = sqliteQuery(connection);
  const databases: Array<{ seq: number; name: string; file: string }> = await query.all('PRAGMA database_list');
  const order = ['temp', 'main', ...databases.filter(({ seq }) => Number(seq) > 1).map(({ name }) => name)];
  const relations: Array<SQLiteLocation & { type: string }> = await query.all('SELECT schema, name, type FROM pragma_table_list');
  const resolve = (name: string, schema?: string): SQLiteLocation => {
    const matching = relations.filter((entry) => foldSQLite(entry.name) === foldSQLite(name));
    const requested = schema && order.find((entry) => foldSQLite(entry) === foldSQLite(schema));
    const hit = (schema ? ['temp', requested ?? schema] : order).flatMap((database) => matching.filter((entry) => entry.schema === database))[0];
    if (!hit) return { schema: schema ?? 'main', name };
    if (hit.schema === 'temp' || hit.type !== 'table' ||
        (hit.schema !== 'main' && !databases.find(({ name }) => name === hit.schema)?.file)) {
      throw new Error(`Cannot verify SQLite migration target ${qualifiedSQLite(hit)}: expected an ordinary persistent table without a temporary shadow.`);
    }
    return hit;
  };

  const tokenModel = sqlitePhysicalModel(adapter, OAUTH_TOKEN_MODEL);
  const token = resolve(tokenModel?.table ?? resolvePhysicalTableName(library.namespace, OAUTH_TOKEN_MODEL));
  const declared = library.tables.find(({ modelName }) => modelName === OAUTH_TOKEN_MODEL);
  const exists = relations.some(({ schema, name }) => schema === token.schema && name === token.name);
  if (!declared && !exists && !tokenModel) return undefined;
  if (adapter.type === 'prisma' && !tokenModel) throw new Error('Cannot verify SQLite AuthFn token mapping. Configure a Prisma delegate for oauth_provider_tokens.');
  const mappedMarker = tokenModel?.columns.get('placementRetiredIndexId') ?? tokenModel?.columns.get(OAUTH_MARKER_COLUMN);
  const marker = mappedMarker ?? OAUTH_MARKER_COLUMN;
  const refuse = (reason: string): never => {
    throw new Error(`Cannot verify AuthFn marker ${qualifiedSQLite(token)}.${quote(marker)}: ${reason}. Correct the SQLite schema or migration plan and regenerate.`);
  };
  if (adapter.type === 'prisma' && !mappedMarker) refuse('the Prisma client does not expose the physical retirement marker column');
  if (adapter.type === 'drizzle' && adapter.drizzle?.schema && !tokenModel) refuse('the Drizzle schema does not expose the token table mapping');
  assertPlacementId(library.placementIndexId, refuse);

  const trackerModel = sqlitePhysicalModel(adapter, '_superfunctions_schema_versions', adapter.prisma?.schemaVersionsTable);
  const trackerName = trackerModel?.table ?? adapter.kysely?.schemaVersionsTable ?? '_superfunctions_schema_versions';
  const [database, trackerTable] = trackerName.split('.');
  const trackerTarget = adapter.type === 'kysely' && trackerTable ? resolve(trackerTable, database) : resolve(trackerName);
  const namespace = trackerModel?.columns.get('namespace') ?? 'namespace';
  const version = trackerModel?.columns.get('version') ?? 'version';
  const trackerColumns = await query.all('SELECT name FROM pragma_table_xinfo(?, ?)', [trackerTarget.name, trackerTarget.schema]);
  const timestamp = trackerModel?.columns.get('appliedAt') ?? trackerModel?.columns.get('updated_at')
    ?? (trackerColumns.some(({ name }: { name: string }) => name === 'updated_at') ? 'updated_at' : undefined);
  const tracker = { schema: trackerTarget.schema, table: trackerTarget.name, namespace, version, timestamp };
  const trackerRows = await query.all(`SELECT ${quote(version)} AS version FROM ${qualifiedSQLite(trackerTarget)} WHERE ${quote(namespace)} = ?`, [library.namespace]);
  if (trackerRows.length !== 1 || Number(trackerRows[0].version) !== fromVersion) refuse('adapter and physical version tracker disagree');

  const targets = library.tables.map((table) => {
    const model = table === declared ? tokenModel : sqlitePhysicalModel(adapter, table.modelName);
    if (adapter.type === 'prisma' && !model) refuse(`unresolved Prisma mapping for ${table.modelName}`);
    const target = table === declared ? token : resolve(model?.table ?? resolvePhysicalTableName(library.namespace, table.modelName));
    const fields = Object.fromEntries(Object.entries(table.fields).map(([key, field]) => {
      const physical = field.fieldName ?? key;
      return [key, { ...field, fieldName: model?.columns.get(key) ?? model?.columns.get(physical) ?? physical }];
    }));
    if (table === declared) {
      const planned = Object.values(fields).find(({ fieldName }) => foldSQLite(fieldName) === foldSQLite(marker));
      if (planned && (planned.type !== 'string' || planned.required || planned.unique || planned.defaultValue != null || planned.references)) {
        refuse('the planned marker must be a nullable text field with a NULL default and without constraints');
      }
    }
    return { ...target, table: { ...table, fields } };
  });
  const locations = [...targets, ...(!declared ? [token] : []), trackerTarget];
  const keys = locations.map(({ schema, name }) => JSON.stringify([schema, foldSQLite(name)]));
  if (new Set(keys).size !== keys.length) refuse('multiple models resolve to the same SQLite table');
  if (locations.some(({ name }) => name.includes('\0')) || /[\/\\\0\r\n\u2028\u2029]/.test(library.namespace)) refuse('an identifier cannot be used in the migration file');

  const plan = createMigrationPlan(library.namespace, fromVersion, library.version, []);
  const affected: SQLiteLocation[] = [token, trackerTarget];
  const temp: SQLiteObject[] = await query.all("SELECT * FROM temp.sqlite_schema WHERE type IN ('view', 'trigger') ORDER BY type, name, tbl_name");
  const markerSpellings = [marker, quote(marker), sqliteString(marker), '`' + marker.replaceAll('`', '``') + '`'].map(foldSQLite);
  const tempDependency = temp.find(({ sql }) => sql && markerSpellings.some((spelling) => foldSQLite(sql).includes(spelling)));
  if (tempDependency) refuse(`temporary ${tempDependency.type} ${tempDependency.name} may depend on the marker`);
  const tempSelect = sqliteSnapshot('temp', []);
  const tempSnapshot = JSON.stringify(temp.map(({ type, name, tbl_name, sql }) => [type, name, tbl_name, sql]));
  const tempCheck = `(${tempSelect}) = ${sqliteString(tempSnapshot)}`;
  const snapshots: Array<{ select: string; before: unknown; after?: unknown; reverted?: unknown }> = [];
  const scratch = await openSQLiteSchemaCopy();
  try {
    for (const schema of new Set(locations.map(({ schema }) => schema))) {
      const catalog: SQLiteObject[] = await query.all(`SELECT type, name, tbl_name, sql FROM ${sqliteCatalog(schema)} ORDER BY rowid`);
      if (schema !== 'main') scratch.exec(`ATTACH DATABASE ':memory:' AS ${quote(schema)}`);
      const tableKinds = new Map(relations.filter((relation) => relation.schema === schema).map(({ name, type }) => [name, type]));
      for (const { sql, name } of catalog) {
        if (!sql || name.startsWith('sqlite_') || tableKinds.get(name) === 'shadow') continue;
        try {
          scratch.prepare(qualifiedSQLiteDefinition(schema, sql)).run();
        } catch (error) {
          // A virtual table cannot be a migration target. If a needed object depends on it,
          // the snapshot comparison or subsequent DDL and rename probe will reject the copy.
          if (tableKinds.get(name) !== 'virtual' || !(error instanceof Error) || !/^no such module: /i.test(error.message)) throw error;
        }
      }
      const current = await introspectSQLite(sqliteQuery(scratch), undefined, schema);
      const claims = new Set<string>();
      for (const { name, table } of targets.filter((target) => target.schema === schema)) {
        const existing = current.find((entry) => entry.name === name);
        const columns = new Map(Object.values(table.fields).map(({ fieldName }) => [foldSQLite(fieldName!), fieldName!]));
        const indexes = new Map(table.indexes?.map(({ name }) => [foldSQLite(name), name]));
        const match = (column: string) => column == null ? column : columns.get(foldSQLite(column)) ?? column;
        const normalized = existing && {
          ...existing,
          columns: existing.columns.map((column) => ({ ...column, columnName: match(column.columnName) })),
          indexes: existing.indexes.map((index) => ({
            ...index, name: indexes.get(foldSQLite(index.name)) ?? index.name, columns: index.columns.map(match),
            ...(index.sqlitePartial ? { indexType: 'partial' } : {}),
          })),
        };
        const [diff] = diffTables([table], normalized ? [normalized] : [], library.namespace,
          { physicalTables: new Map([[name, table]]) });
        if (!diff) continue;
        diff.tableSchema = schema;
        plan.changes.push(diff);
        affected.push({ schema, name });
        for (const index of diff.action === 'create' ? table.indexes ?? [] : [...diff.missingIndexes ?? [], ...diff.changedIndexes ?? []]) {
          const key = foldSQLite(index.name);
          if (index.name.includes('\0') || claims.has(key)) refuse(`invalid or duplicate SQLite index name ${index.name}`);
          claims.add(key);
          const changed = diff.changedIndexes?.find((entry) => entry.name === index.name);
          for (const object of catalog.filter((entry) => foldSQLite(entry.name) === key)) {
            if (!changed || object.type !== 'index' || object.tbl_name !== name || !object.sql) {
              refuse(`index name ${index.name} is occupied by ${object.type} ${object.name}`);
            }
            changed!.current.sqliteDefinition = qualifiedSQLiteDefinition(schema, object.sql!);
          }
          if (changed && !changed.current.sqliteDefinition) refuse(`cannot verify the original definition of index ${index.name}`);
        }
      }
      const names = affected.filter((target) => target.schema === schema).map(({ name }) => name);
      const trigger = [...catalog, ...temp].find(({ type, tbl_name }) => type === 'trigger' && names.some((name) => foldSQLite(tbl_name) === foldSQLite(name)));
      if (trigger) refuse(`trigger ${trigger.name} on ${schema}.${trigger.tbl_name}`);
      if (!names.length) continue;
      const select = sqliteSnapshot(schema, names, [...claims]);
      const before = Object.values((await query.all(select))[0])[0];
      if (Object.values(scratch.prepare(select).get()!)[0] !== before) refuse(`cannot reproduce the verified SQLite catalog in ${schema}`);
      snapshots.push({ select, before });
    }
    const probe = 'authfn_marker_probe_' + randomUUID().replaceAll('-', '');
    if (exists && scratch.prepare('SELECT 1 FROM pragma_table_xinfo(?, ?) WHERE name = ? COLLATE NOCASE').get(token.name, token.schema, marker)) {
      assertSQLiteMarker(scratch, token, marker, probe);
    }
    for (const sql of generateMigrationStatements(plan, library.tables, 'sqlite')) {
      if (sql && !sql.startsWith('--')) scratch.prepare(sql).run();
    }
    assertSQLiteMarker(scratch, token, marker, probe);
    for (const diff of plan.changes.filter(({ changedIndexes }) => changedIndexes?.length)) {
      const schema = diff.tableSchema!;
      const children = scratch.prepare(`SELECT name FROM ${sqliteCatalog(schema)} AS child WHERE type = 'table'
        AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(child.name, ?) WHERE "table" = ? COLLATE NOCASE)`).all(schema, diff.tableName);
      for (const child of children) {
        try {
          scratch.prepare('SELECT * FROM pragma_foreign_key_check(?, ?)').all(String(child.name), schema);
        } catch {
          refuse(`index replacement on ${schema}.${diff.tableName} would invalidate an incoming foreign key on ${child.name}`);
        }
      }
    }
    for (const snapshot of snapshots) snapshot.after = Object.values(scratch.prepare(snapshot.select).get()!)[0];
    for (const sql of sqliteUndoStatements(plan)) scratch.prepare(sql).run();
    for (const snapshot of snapshots) snapshot.reverted = Object.values(scratch.prepare(snapshot.select).get()!)[0];
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Cannot verify AuthFn marker')) throw error;
    refuse((error as Error).message);
  } finally {
    scratch.close();
  }
  const shadowCheck = `NOT EXISTS (SELECT 1 FROM temp.sqlite_schema WHERE tbl_name COLLATE NOCASE IN (${affected.map(({ name }) => sqliteString(name)).join(', ')}))`;
  const lookupChecks = affected.filter((target) => target.schema !== 'main' && target !== trackerTarget).map(({ schema, name }) =>
    `EXISTS (SELECT 1 FROM pragma_database_list AS target WHERE target.name = ${sqliteString(schema)} AND target.file <> ''
      AND NOT EXISTS (SELECT 1 FROM pragma_table_list AS relation JOIN pragma_database_list AS source ON source.name = relation.schema
        WHERE source.seq < target.seq AND relation.name = ${sqliteString(name)} COLLATE NOCASE))`);
  const predicate = (phase: 'before' | 'after' | 'reverted') => [shadowCheck, tempCheck, ...lookupChecks, ...snapshots.map((snapshot) =>
    `(${snapshot.select}) = ${sqliteString(String(snapshot[phase]))}`)].join(' AND ');
  plan.sqliteVerification = {
    before: predicate('before'), after: predicate('after'), reverted: predicate('reverted'), tracker,
    affectedTables: affected.map(({ name }) => foldSQLite(name)),
  };
  return plan;
}

import type { RawSqlExecutor, SqliteForeignKey, SqliteForeignKeyAction, SqliteModelInspection } from '../adapter/types.js';

export interface SqliteModelMapping {
  table: string;
  schema?: string;
  columns: Readonly<Record<string, string>>;
}

// Resolve unqualified names in SQLite's lookup order (temp, main, then attached
// databases in attachment order). Read columns and outgoing keys in the same
// statement so a concurrent DDL change cannot mix two versions of the table.
function inspectionStatement(platform: 'sqlite' | 'd1'): string {
  // D1 supports temp and main and denies PRAGMA database_list.
  const join = platform === 'sqlite' ? 'JOIN pragma_database_list() AS d ON d.name = t.schema' : '';
  const databaseOrder = platform === 'sqlite' ? 'd.seq' : '0';
  return `
  WITH resolved AS (
    SELECT t.name, t.schema, t.type
    FROM pragma_table_list(?) AS t
    ${join}
    WHERE (? IS NULL OR t.schema = ? COLLATE NOCASE)
    ORDER BY CASE WHEN t.schema = 'temp' THEN -1 ELSE ${databaseOrder} END
    LIMIT 1
  )
  SELECT ' ' || json_object(
    'name', t.name,
    'schema', t.schema,
    'type', t.type,
    'columns', json((SELECT json_group_array(c.name) FROM pragma_table_xinfo(t.name, t.schema) AS c)),
    'foreignKeys', json((SELECT json_group_array(json_array(f.id, f.seq, f."table", f."from", f."to", f.on_delete, f.on_update))
      FROM pragma_foreign_key_list(t.name, t.schema) AS f))
  ) AS metadata
  FROM resolved AS t
  `;
}

type InspectionResult =
  | { status: 'ok'; inspection: SqliteModelInspection }
  | { status: 'missing-table' }
  | { status: 'missing-column'; field: string };

export async function readSqliteModel(
  query: RawSqlExecutor['query'],
  mapping: SqliteModelMapping,
  platform: 'sqlite' | 'd1' = 'sqlite',
): Promise<InspectionResult> {
  const schema = mapping.schema ?? null;
  const [row] = await query(inspectionStatement(platform), [mapping.table, schema, schema]);
  if (!row) return { status: 'missing-table' };

  // The leading JSON whitespace keeps Kysely's eager JSON result plugin from
  // decoding identifiers that themselves look like JSON arrays or objects.
  const metadata: unknown = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : undefined;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('Invalid SQLite metadata result');
  }
  const { name, schema: schemaName, type, columns: storedColumns, foreignKeys: storedKeys } =
    metadata as Record<string, unknown>;
  if (!isName(name) || !isName(schemaName) ||
    (type !== 'table' && type !== 'virtual' && type !== 'shadow') ||
    !Array.isArray(storedColumns) || !Array.isArray(storedKeys)) {
    throw new Error('SQLite metadata did not describe a table');
  }

  const physicalColumns = new Map<string, string>();
  for (const column of storedColumns) {
    if (!isName(column)) throw new Error('Invalid SQLite column metadata');
    physicalColumns.set(foldIdentifier(column), column);
  }
  if (physicalColumns.size === 0) throw new Error('SQLite returned no column metadata for the table');

  const columns: [string, string][] = [];
  for (const [field, name] of Object.entries(mapping.columns)) {
    const physicalName = physicalColumns.get(foldIdentifier(name));
    if (physicalName === undefined) return { status: 'missing-column', field };
    columns.push([field, physicalName]);
  }

  const foreignKeys = groupForeignKeys(name, physicalColumns, storedKeys);
  return {
    status: 'ok',
    inspection: { table: name, schema: schemaName, columns: Object.fromEntries(columns), foreignKeys },
  };
}

function foldIdentifier(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function isName(value: unknown): value is string {
  return typeof value === 'string';
}

function isAction(value: unknown): value is SqliteForeignKeyAction {
  return value === 'NO ACTION' || value === 'RESTRICT' || value === 'CASCADE' || value === 'SET NULL' || value === 'SET DEFAULT';
}

type ForeignKeyColumn = { seq: number; source: string; target: string | null };

function groupForeignKeys(
  sourceTable: string,
  columns: ReadonlyMap<string, string>,
  rows: unknown[],
): SqliteForeignKey[] {
  const groups = new Map<number, {
    targetTable: string;
    onDelete: SqliteForeignKeyAction;
    onUpdate: SqliteForeignKeyAction;
    columns: ForeignKeyColumn[];
  }>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 7) throw new Error('Invalid SQLite foreign-key metadata');
    const [id, seq, table, from, to, onDelete, onUpdate] = row;
    const source = isName(from) ? columns.get(foldIdentifier(from)) : undefined;
    if (!Number.isSafeInteger(id) || id < 0 || !Number.isSafeInteger(seq) || seq < 0 ||
      source === undefined || !isName(table) || (to !== null && !isName(to)) ||
      !isAction(onDelete) || !isAction(onUpdate)) {
      throw new Error('Invalid SQLite foreign-key metadata');
    }

    const selfReference = foldIdentifier(table) === foldIdentifier(sourceTable);
    const targetTable = selfReference ? sourceTable : table;
    const target = selfReference && to !== null ? columns.get(foldIdentifier(to)) ?? to : to;
    const group = groups.get(id) ?? { targetTable, onDelete, onUpdate, columns: [] };
    if (group.targetTable !== targetTable || group.onDelete !== onDelete || group.onUpdate !== onUpdate) {
      throw new Error('Inconsistent SQLite foreign-key metadata');
    }
    group.columns.push({ seq, source, target });
    groups.set(id, group);
  }

  return Array.from(groups.values(), ({ columns, ...key }) => {
    columns.sort((a, b) => a.seq - b.seq);
    if (columns.some((column, index) => column.seq !== index)) {
      throw new Error('Incomplete SQLite foreign-key metadata');
    }
    return {
      ...key,
      sourceTable,
      sourceColumns: columns.map((column) => column.source),
      targetColumns: columns.map((column) => column.target),
    };
  });
}

import type { RawSqlExecutor, SqliteForeignKey, SqliteForeignKeyAction, SqliteModelInspection } from '../adapter/types.js';

export interface SqliteModelMapping {
  table: string;
  schema?: string;
  columns: Readonly<Record<string, string>>;
}

// Resolve unqualified names in SQLite's lookup order (temp, main, then attached
// databases in attachment order). Read columns and outgoing keys in the same
// statement so a concurrent DDL change cannot mix two versions of the table.
function inspectionStatement(platform: 'sqlite' | 'd1', attachedSchema?: string): string {
  // D1 supports temp and main and denies PRAGMA database_list.
  const join = platform === 'sqlite' ? 'JOIN pragma_database_list() AS d ON d.name = t.schema' : '';
  const databaseOrder = platform === 'sqlite' ? 'd.seq' : '0';
  const catalog = (schema: string) => {
    const identifier = '"' + schema.replace(/"/g, '""') + '"';
    return `(SELECT sql FROM ${identifier}.sqlite_schema WHERE name = t.name AND type = 'table')`;
  };
  const attachedCatalog = attachedSchema === undefined ? '' : `WHEN ? THEN ${catalog(attachedSchema)}`;
  // A usable catalog PRAGMA and no columns for the requested table together
  // distinguish a missing table from a suppressed table-list result.
  const databaseListAvailable = platform === 'sqlite'
    ? "AND EXISTS (SELECT 1 FROM pragma_database_list() WHERE name = 'main')"
    : '';
  return `
  WITH requested AS (SELECT ? AS name, ? AS schema),
  resolved AS (
    SELECT t.name, t.schema, t.type, t.ncol
    FROM requested AS r CROSS JOIN pragma_table_list(r.name) AS t
    ${join}
    WHERE (r.schema IS NULL OR t.schema = r.schema COLLATE NOCASE)
    ORDER BY CASE WHEN t.schema = 'temp' THEN -1 ELSE ${databaseOrder} END
    LIMIT 1
  )
  SELECT ' ' || json_object(
    'name', t.name,
    'schema', t.schema,
    'type', t.type,
    'columnCount', t.ncol,
    'ddl', CASE t.schema
      WHEN 'main' THEN ${catalog('main')}
      WHEN 'temp' THEN ${catalog('temp')}
      ${attachedCatalog}
    END,
    'confirmedMissing', CASE WHEN t.name IS NULL THEN
      EXISTS (SELECT 1 FROM pragma_table_list('sqlite_master') WHERE schema = 'main')
      ${databaseListAvailable}
      AND NOT EXISTS (SELECT 1 FROM pragma_table_xinfo(r.name, r.schema))
    END,
    'columns', CASE WHEN t.name IS NOT NULL THEN
      json((SELECT json_group_array(c.name) FROM pragma_table_xinfo(t.name, t.schema) AS c))
    END,
    'foreignKeys', CASE WHEN t.name IS NOT NULL THEN
      json((SELECT json_group_array(json_array(f.id, f.seq, f."table", f."from", f."to", f.on_delete, f.on_update))
        FROM pragma_foreign_key_list(t.name, t.schema) AS f))
    END
  ) AS metadata
  FROM requested AS r LEFT JOIN resolved AS t ON 1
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
  const initial = await readMetadata(query, mapping, platform);
  if (initial.name === null && initial.confirmedMissing === 1) return { status: 'missing-table' };

  // Qualifying an attached catalog requires its name up front. Read the full
  // result again so the DDL and PRAGMAs describe the same schema snapshot.
  let metadata = initial;
  if (platform === 'sqlite' && isName(initial.schema) && initial.schema !== 'main' && initial.schema !== 'temp' &&
    Array.isArray(initial.foreignKeys) && initial.foreignKeys.length === 0) {
    metadata = await readMetadata(query, mapping, platform, initial.schema);
    if (metadata.schema !== initial.schema) throw new Error('SQLite table resolution changed during inspection');
  }
  const { name, schema: schemaName, type, columnCount, ddl, columns: storedColumns, foreignKeys: storedKeys } = metadata;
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
  if (physicalColumns.size === 0 || physicalColumns.size !== columnCount) {
    throw new Error('SQLite returned incomplete column metadata for the table');
  }
  if (storedKeys.length === 0 && (typeof ddl !== 'string' || !ddl.trim() || hasReferencesKeyword(ddl))) {
    throw new Error('Could not confirm that the SQLite table has no foreign keys');
  }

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

async function readMetadata(
  query: RawSqlExecutor['query'],
  mapping: SqliteModelMapping,
  platform: 'sqlite' | 'd1',
  attachedSchema?: string,
): Promise<Record<string, unknown>> {
  const params = [mapping.table, mapping.schema ?? null];
  if (attachedSchema !== undefined) params.push(attachedSchema);
  const [row] = await query(inspectionStatement(platform, attachedSchema), params);
  // The leading JSON whitespace keeps Kysely's eager JSON result plugin from
  // decoding identifiers that themselves look like JSON arrays or objects.
  const metadata: unknown = typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : undefined;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('Invalid SQLite metadata result');
  }
  return metadata as Record<string, unknown>;
}

function hasReferencesKeyword(ddl: string): boolean {
  // SQLite can suppress PRAGMA rows through its authorizer. To verify an
  // empty list, check for REFERENCES outside comments and quoted SQL tokens.
  const tokens = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\w$\u0080-\uFFFF]+/g;
  for (const [token] of ddl.matchAll(tokens)) {
    if (token.toUpperCase() === 'REFERENCES') return true;
  }
  return false;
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

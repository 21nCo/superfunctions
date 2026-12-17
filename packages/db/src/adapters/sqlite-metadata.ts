import type { RawSqlExecutor, SqliteForeignKey, SqliteForeignKeyAction, SqliteModelInspection } from '../adapter/types.js';

export interface SqliteModelMapping {
  table: string;
  schema?: string;
  columns: Readonly<Record<string, string>>;
}

type SqlitePlatform = 'sqlite' | 'd1';

type TableCandidate = {
  schema: string;
  name: string;
  type: string;
  columnCount: number;
};

function sqliteCatalog(schema: string): string {
  return `"${schema.replaceAll('"', '""')}".sqlite_schema`;
}

function snapshotStatement(platform: SqlitePlatform, selected?: TableCandidate, checkedSchemas: readonly string[] = []): string {
  // D1 supports main and temp and denies PRAGMA database_list.
  const catalogs = platform === 'd1'
    ? "json_array(json_array('main', 0), json_array('temp', 1))"
    : '(SELECT json_group_array(json_array(name, seq)) FROM pragma_database_list())';
  const checksAbsence = checkedSchemas.length > 0;
  const nameBytes = checksAbsence ? ', CAST(? AS BLOB) AS uppercase_name, CAST(? AS BLOB) AS lowercase_name' : '';
  // Even BINARY can be redefined. Use BLOB comparisons and trust SQLite's
  // length/substr built-ins as we do its json_* functions. Enumerating the byte
  // positions in SQL keeps the statement size fixed for long identifiers.
  const namePositions = checksAbsence ? `, name_positions(position) AS (
    SELECT 1 FROM requested WHERE length(lowercase_name) > 0
    UNION ALL
    SELECT position + 1 FROM name_positions CROSS JOIN requested WHERE position < length(lowercase_name)
  )` : '';
  const matchingName = `catalog.name IS NULL OR (
    length(CAST(catalog.name AS BLOB)) = length(r.lowercase_name)
    AND NOT EXISTS (
      SELECT 1 FROM name_positions AS p
      WHERE substr(CAST(catalog.name AS BLOB), p.position, 1) NOT IN (
        substr(r.uppercase_name, p.position, 1), substr(r.lowercase_name, p.position, 1)
      )
    )
  )`;
  const details = selected ? `
    'ddl', (SELECT sql FROM ${sqliteCatalog(selected.schema)}
      WHERE CAST(name AS BLOB) = CAST(s.name AS BLOB) AND CAST(type AS BLOB) = CAST('table' AS BLOB)),
    'columns', json((SELECT json_group_array(c.name) FROM pragma_table_xinfo(s.name, s.schema) AS c)),
    'foreignKeys', json((SELECT json_group_array(json_array(f.id, f.seq, f."table", f."from", f."to", f.on_delete, f.on_update))
      FROM pragma_foreign_key_list(s.name, s.schema) AS f))
  ` : `
    'checkedCatalogs', json_array(${checkedSchemas.map((schema) =>
      `json((SELECT json_group_array(json_array(catalog.name, catalog.type))
        FROM ${sqliteCatalog(schema)} AS catalog WHERE ${matchingName}))`).join(', ')})
  `;
  return `
  WITH${checksAbsence ? ' RECURSIVE' : ''} requested AS (SELECT ? AS name${nameBytes})${namePositions}${selected ? ', selected AS (SELECT ? AS name, ? AS schema)' : ''}
  SELECT ' ' || json_object(
    'catalogs', json(${catalogs}),
    'tables', json((SELECT json_group_array(json_array(t.schema, t.name, t.type, t.ncol))
      FROM pragma_table_list(r.name) AS t)),
    ${details}
  ) AS metadata
  FROM requested AS r${selected ? ' CROSS JOIN selected AS s' : ''}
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
  const initial = await readMetadata(query, snapshotStatement(platform), [mapping.table]);
  const { table: selected, schemas } = resolveTable(initial, mapping);
  if (selected === undefined) {
    await confirmTableAbsent(query, mapping, platform, schemas);
    return { status: 'missing-table' };
  }

  // Verify the winner in the same snapshot as the DDL, column and FK reads
  // so a concurrent schema change cannot make those reads describe a decoy.
  const metadata = await readMetadata(query, snapshotStatement(platform, selected), [mapping.table, selected.name, selected.schema]);
  const winner = resolveTable(metadata, mapping).table;
  if (winner?.schema !== selected.schema || winner.name !== selected.name) {
    throw new Error('SQLite table resolution changed during inspection');
  }
  const { name, schema: schemaName, type, columnCount } = winner;
  const { ddl, columns: storedColumns, foreignKeys: storedKeys } = metadata;
  if ((type !== 'table' && type !== 'virtual' && type !== 'shadow') ||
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
  const foreignKeys = groupForeignKeys(name, physicalColumns, storedKeys);
  verifyForeignKeys(ddl, type, foreignKeys);

  const columns: [string, string][] = [];
  for (const [field, name] of Object.entries(mapping.columns)) {
    const physicalName = physicalColumns.get(foldIdentifier(name));
    if (physicalName === undefined) return { status: 'missing-column', field };
    columns.push([field, physicalName]);
  }

  return {
    status: 'ok',
    inspection: { table: name, schema: schemaName, columns: Object.fromEntries(columns), foreignKeys },
  };
}

async function confirmTableAbsent(
  query: RawSqlExecutor['query'],
  mapping: SqliteModelMapping,
  platform: SqlitePlatform,
  schemas: readonly string[],
): Promise<void> {
  if (isCatalogAlias(mapping.table)) throw new Error('Could not confirm absence in the SQLite catalogs');
  if (schemas.length === 0) return;

  // table_list can be hidden by an authorizer. Check the same search set
  // against sqlite_schema, retaining redacted names to fail closed.
  const uppercaseName = mapping.table.replace(/[a-z]/g, (letter) => letter.toUpperCase());
  const requestedName = foldIdentifier(mapping.table);
  const absence = await readMetadata(query, snapshotStatement(platform, undefined, schemas),
    [mapping.table, uppercaseName, requestedName]);
  const current = resolveTable(absence, mapping);
  const checked = absence.checkedCatalogs;
  if (current.table !== undefined || !Array.isArray(checked) || checked.length !== schemas.length ||
    current.schemas.some((schema) => !schemas.includes(schema))) {
    throw new Error('Could not confirm absence in the SQLite catalogs');
  }
  for (const schema of current.schemas) {
    const entries = checked[schemas.indexOf(schema)];
    if (!Array.isArray(entries) || entries.some((entry) => !Array.isArray(entry) || entry.length !== 2 ||
      !isName(entry[0]) || (foldIdentifier(entry[0]) === requestedName &&
        (entry[1] === 'table' || entry[1] === 'view' || entry[1] === null)))) {
      throw new Error(schema === 'main' || schema === 'temp'
        ? 'Could not confirm absence in the SQLite catalogs'
        : 'Could not confirm absence in the attached SQLite catalogs');
    }
  }
}

function resolveTable(metadata: Record<string, unknown>, mapping: SqliteModelMapping) {
  const order = catalogOrder(metadata.catalogs);
  const requestedSchema = mapping.schema === undefined ? undefined : foldIdentifier(mapping.schema);
  const schemas = requestedSchema === undefined ? order : order.filter((schema) => foldIdentifier(schema) === requestedSchema);
  const requestedName = foldIdentifier(mapping.table);
  const tables = new Map<string, TableCandidate>();
  if (!Array.isArray(metadata.tables)) throw new Error('Could not confirm absence in the SQLite catalogs');
  for (const row of metadata.tables) {
    if (!Array.isArray(row) || row.length !== 4) throw new Error('Invalid SQLite table metadata');
    const [schema, name, type, columnCount] = row;
    if (!isName(schema) || !isName(name)) throw new Error('Could not confirm absence in the SQLite catalogs');
    if (!order.includes(schema)) throw new Error('SQLite catalog metadata did not match the requested schema');
    if ((foldIdentifier(name) !== requestedName && !isCatalogAlias(requestedName)) ||
      !isName(type) || !Number.isSafeInteger(columnCount) || columnCount < 0 || tables.has(schema)) {
      throw new Error('Invalid SQLite table metadata');
    }
    tables.set(schema, { schema, name, type, columnCount });
  }
  const schema = schemas.find((name) => tables.has(name));
  return { table: schema === undefined ? undefined : tables.get(schema), schemas };
}

function catalogOrder(catalogs: unknown): string[] {
  const names = new Set<string>();
  const sequences = new Set<number>();
  const attached: [string, number][] = [];
  if (Array.isArray(catalogs)) {
    for (const row of catalogs) {
      if (!Array.isArray(row) || row.length !== 2) throw new Error('Could not verify the SQLite catalog lookup order');
      const [name, seq] = row;
      if (!isName(name) || !Number.isSafeInteger(seq) || seq < 0 ||
        names.has(foldIdentifier(name)) || sequences.has(seq)) {
        throw new Error('Could not verify the SQLite catalog lookup order');
      }
      names.add(foldIdentifier(name));
      sequences.add(seq);
      if (name !== 'main' && name !== 'temp') attached.push([name, seq]);
    }
  }
  if (!names.has('main')) throw new Error('Could not verify the SQLite catalog lookup order');
  // SQLite can omit temp from database_list until it is initialized.
  attached.sort((a, b) => a[1] - b[1]);
  return ['temp', 'main', ...attached.map(([name]) => name)];
}

function isCatalogAlias(name: string): boolean {
  return ['sqlite_schema', 'sqlite_master', 'sqlite_temp_schema', 'sqlite_temp_master'].includes(foldIdentifier(name));
}

async function readMetadata(
  query: RawSqlExecutor['query'],
  statement: string,
  params: readonly string[],
): Promise<Record<string, unknown>> {
  const [row] = await query(statement, params);
  // The leading JSON whitespace keeps Kysely's eager JSON result plugin from
  // decoding identifiers that themselves look like JSON arrays or objects.
  const metadata: unknown = typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : undefined;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('Invalid SQLite metadata result');
  }
  return metadata as Record<string, unknown>;
}

export function* scanSqliteTokens(sql: string): Generator<{ token: string; start: number }> {
  const word = /[\w$\u0080-\uFFFF]+/y;
  const whitespace = /[\t\n\v\f\r \uFEFF]/;
  for (let start = 0; start < sql.length;) {
    const first = sql[start];
    if (whitespace.test(first)) {
      start++;
      continue;
    }
    if (sql.startsWith('--', start)) {
      const newline = sql.indexOf('\n', start + 2);
      start = newline === -1 ? sql.length : newline + 1;
      continue;
    }
    if (sql.startsWith('/*', start)) {
      const end = sql.indexOf('*/', start + 2);
      start = end === -1 ? sql.length : end + 2;
      continue;
    }
    word.lastIndex = start;
    const end = quotedTokenEnd(sql, start) ?? (word.test(sql) ? word.lastIndex : start + 1);
    yield { token: sql.slice(start, end), start };
    start = end;
  }
}

function quotedTokenEnd(sql: string, start: number): number | undefined {
  const first = sql[start];
  if (first !== "'" && first !== '"' && first !== '`' && first !== '[') return undefined;
  const delimiter = first === '[' ? ']' : first;
  let end = sql.indexOf(delimiter, start + 1);
  while (end !== -1 && first !== '[' && sql[end + 1] === delimiter) {
    end = sql.indexOf(delimiter, end + 2);
  }
  return end === -1 ? sql.length : end + 1;
}

function declaredForeignKeyShapes(ddl: string): number[] {
  const tokens = Array.from(scanSqliteTokens(ddl), ({ token }) => foldIdentifier(token));
  const shapes: number[] = [];
  let depth = 0;
  let sourceArity = 0;
  for (const [index, token] of tokens.entries()) {
    if (token === '(') {
      if (depth === 1) {
        sourceArity = Number(tokens[index - 2] === 'foreign' && tokens[index - 1] === 'key');
      }
      depth++;
    } else if (token === ')') {
      depth--;
    } else if (token === ',' && depth === 2 && sourceArity > 0) {
      sourceArity++;
    } else if (token === 'references' && depth === 1) {
      // A table constraint follows FOREIGN KEY (...). An inline REFERENCES
      // always has one source column, even after another column constraint.
      const arity = tokens[index - 1] === ')' ? Math.max(sourceArity, 1) : 1;
      shapes.push(foreignKeyShape(arity, tokens[index + 2] === '('));
    }
  }
  return shapes;
}

function foreignKeyShape(arity: number, explicitTarget: boolean): number {
  return arity * 2 + Number(explicitTarget);
}

function verifyForeignKeys(ddl: unknown, type: string, keys: SqliteForeignKey[]): void {
  const message = 'Could not verify complete SQLite foreign-key metadata';
  if (typeof ddl !== 'string' || !ddl.trim()) throw new Error(message);
  // Virtual table arguments belong to the module, so they cannot declare FKs.
  const declared = type === 'virtual' ? [] : declaredForeignKeyShapes(ddl);
  if (declared.length !== keys.length) throw new Error(message);
  const reported = keys.map(({ targetColumns }) => {
    const explicit = targetColumns.filter((column) => column !== null).length;
    if (explicit !== 0 && explicit !== targetColumns.length) throw new Error(message);
    return foreignKeyShape(targetColumns.length, explicit > 0);
  });
  // Suppression can remove a whole key, omit trailing rows or mask named
  // targets as NULL. All three change the multiset of key shapes.
  declared.sort((a, b) => a - b);
  reported.sort((a, b) => a - b);
  if (declared.some((shape, index) => shape !== reported[index])) throw new Error(message);
}

export function foldIdentifier(name: string): string {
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

/**
 * Migration file generators for different ORMs
 */

import { createHash } from 'node:crypto';
import type { TableSchema, FieldSchema } from '@superfunctions/db';
import {
  postgresBatchComment, postgresBatchTable, postgresHistoryReceiptColumns, postgresHistoryReceiptComment,
  postgresHistoryReceiptMismatch, postgresHistoryReceiptTable, quotePostgresIdentifier,
} from './introspection.js';
import {
  resolvePhysicalTableName,
  type MigrationPlan,
  type MySqlIndexColumnMetadata,
  type TableDiff,
} from './schema-diff.js';
import {
  MYSQL_MAX_SAFE_INDEXED_VARCHAR_LENGTH,
  hasUnsafeMySqlMetadataSyntax,
  isUnboundedMySqlTextType,
  mysqlColumnTypeFromSnapshot,
  mysqlVarcharLength,
} from './mysql-types.js';

export type Dialect = 'postgres' | 'mysql' | 'sqlite';

/**
 * Map FieldSchema type to SQL type for given dialect
 */
function fieldTypeToSQL(field: FieldSchema, dialect: Dialect, scoped = false): string {
  const baseType = field.type;

  if (isDateField(field)) {
    return dateFieldToSQL(field, dialect, scoped);
  }

  switch (dialect) {
    case 'postgres':
      switch (baseType) {
        case 'number':
          return 'INTEGER';
        case 'bigint':
          return 'BIGINT';
        case 'boolean':
          return 'BOOLEAN';
        case 'json':
          return scoped ? 'pg_catalog.jsonb' : 'JSONB';
        default:
          return scoped ? 'pg_catalog.text' : 'TEXT';
      }

    case 'mysql':
      switch (baseType) {
        case 'string':
          {
            const length = mysqlVarcharLength(field);
            return length === null ? 'TEXT' : `VARCHAR(${length})`;
          }
        case 'number':
          return 'INT';
        case 'bigint':
          return 'BIGINT';
        case 'boolean':
          return 'BOOLEAN';
        case 'json':
          return 'JSON';
        default:
          return 'TEXT';
      }

    case 'sqlite':
      switch (baseType) {
        case 'string':
          return 'TEXT';
        case 'number':
          return 'INTEGER';
        case 'bigint':
          return 'BLOB';
        case 'boolean':
          return 'INTEGER'; // SQLite uses INTEGER for boolean
        case 'json':
          return 'TEXT'; // SQLite stores JSON as TEXT
        default:
          return 'TEXT';
      }
  }
}

function dateFieldToSQL(field: FieldSchema, dialect: Dialect, scoped: boolean): string {
  switch (resolveDateStorageType(field)) {
    case 'timestamp':
      return dialect === 'mysql' ? 'DATETIME' : dialect === 'sqlite' ? 'INTEGER' : 'TIMESTAMP';
    case 'timestamptz':
      if (dialect === 'postgres') return scoped ? 'pg_catalog.timestamptz' : 'TIMESTAMPTZ';
      return dialect === 'sqlite' ? 'INTEGER' : 'TIMESTAMP';
    case 'iso-text':
      return scoped && dialect === 'postgres' ? 'pg_catalog.text' : 'TEXT';
    case 'epoch-ms-integer':
      return dialect === 'sqlite' ? 'INTEGER' : 'BIGINT';
    case 'epoch-ms-bigint':
      return dialect === 'sqlite' ? 'INTEGER' : 'BIGINT';
  }
}

function isDateField(field: FieldSchema): boolean {
  return field.type === 'date' || field.type === 'datetime';
}

function resolveDateValueType(field: FieldSchema): NonNullable<FieldSchema['dateValueType']> {
  return field.dateValueType ?? 'date';
}

function resolveDateStorageType(field: FieldSchema): NonNullable<FieldSchema['dateStorageType']> {
  if (field.dateStorageType) {
    return field.dateStorageType;
  }

  switch (resolveDateValueType(field)) {
    case 'date':
      return 'timestamp';
    case 'iso-string':
      return 'iso-text';
    case 'epoch-ms':
      return 'epoch-ms-bigint';
  }
}

/**
 * Escape SQL string literals to prevent syntax errors
 * Handles single quotes (SQL standard) and backslashes (MySQL)
 */
function escapeSqlString(value: string, dialect: Dialect): string {
  // Escape single quotes by doubling them (SQL standard)
  let escaped = value.replace(/'/g, "''");

  // For MySQL, also escape backslashes
  if (dialect === 'mysql') {
    escaped = escaped.replace(/\\/g, '\\\\');
  }

  return `'${escaped}'`;
}

function postgresString(value: string): string {
  return `E${escapeSqlString(value.replaceAll('\\', '\\\\'), 'postgres')}`;
}

function escapeJavaScriptTemplateLiteral(value: string): string {
  return value
    .replaceAll('\\', String.raw`\\`)
    .replace(/\r/g, '\\r')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');
}

function schemaDefaultClause(field: FieldSchema, dialect: Dialect): string {
  if (field.defaultValue === undefined) return '';
  const value = typeof field.defaultValue === 'string'
    ? escapeSqlString(field.defaultValue, dialect)
    : String(field.defaultValue);
  return ` DEFAULT ${value}`;
}

function introspectedMySqlDefaultClause(input: {
  dataType: string;
  defaultValue?: string | null;
  extra?: string | null;
}): string {
  if (input.defaultValue == null) return '';
  const type = input.dataType.trim().toLowerCase();
  const value = String(input.defaultValue);
  if (
    /^(?:current_timestamp(?:\(\d*\))?|current_date|current_time(?:\(\d*\))?|localtimestamp(?:\(\d*\))?)$/i.test(value) &&
    /^(?:date|datetime|time|timestamp)$/.test(type)
  ) {
    return ` DEFAULT ${value}`;
  }
  if (
    /\bDEFAULT_GENERATED\b/i.test(input.extra ?? '') &&
    /^\([\s\S]+\)$/.test(value.trim())
  ) {
    return ` DEFAULT ${safeMySqlMetadataFragment(value, 'default expression')}`;
  }
  if (/^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit|boolean|bool|year)$/.test(type)) {
    return ` DEFAULT ${value}`;
  }
  return ` DEFAULT ${escapeSqlString(value, 'mysql')}`;
}

type MySqlColumnSnapshot = NonNullable<
  NonNullable<TableDiff['columnChanges']>[number]['current']
>;

function safeMySqlMetadataIdentifier(
  value: string | null | undefined,
  label: string,
): string {
  if (!value) return '';
  if (!/^[A-Za-z0-9_]+$/.test(value)) {
    throw new Error(`Unsupported introspected MySQL ${label}: ${value}`);
  }
  return value;
}

function safeMySqlMetadataFragment(value: string, label: string): string {
  const normalized = value.trim();
  if (hasUnsafeMySqlMetadataSyntax(normalized)) {
    throw new Error(`Unsupported introspected MySQL ${label}: ${value}`);
  }
  return normalized;
}

function mysqlCompleteColumnDefinition(
  sqlType: string,
  nullable: boolean,
  defaultClause: string,
  current: MySqlColumnSnapshot,
): string {
  const stringLike = /(?:char|text|enum|set)/i.test(sqlType);
  const characterSet = stringLike
    ? safeMySqlMetadataIdentifier(current.characterSet, 'character set')
    : '';
  const collation = stringLike
    ? safeMySqlMetadataIdentifier(current.collation, 'collation')
    : '';
  const characterClauses = [
    characterSet ? `CHARACTER SET ${characterSet}` : '',
    collation ? `COLLATE ${collation}` : '',
  ].filter(Boolean).join(' ');
  const comment = current.comment
    ? `COMMENT ${escapeSqlString(current.comment, 'mysql')}`
    : '';
  const visibility = current.isVisible === false ? 'INVISIBLE' : '';
  const rawExtra = safeMySqlMetadataFragment(current.extra ?? '', 'EXTRA');
  const generationMode = rawExtra.match(/\b(VIRTUAL|STORED)\s+GENERATED\b/i)?.[1]
    ?.toUpperCase() ?? '';
  const metadataExtra = rawExtra
    .replace(/\bDEFAULT_GENERATED\b/gi, '')
    .replace(/\b(?:VIRTUAL|STORED)\s+GENERATED\b/gi, '')
    .replace(/\bINVISIBLE\b/gi, '');
  const extra = (/^(?:DATE|DATETIME|TIME|TIMESTAMP)\b/i.test(sqlType)
    ? metadataExtra
    : metadataExtra.replace(/(?:^|\s)ON UPDATE\b[\s\S]*$/i, ''))
    .replace(/\s+/g, ' ')
    .trim();
  const generationExpression = current.generationExpression?.trim();

  if (generationExpression) {
    const expression = safeMySqlMetadataFragment(
      generationExpression,
      'generation expression',
    );
    return [
      sqlType,
      characterClauses,
      `GENERATED ALWAYS AS (${expression})`,
      generationMode,
      nullable ? 'NULL' : 'NOT NULL',
      extra,
      visibility,
      comment,
    ].filter(Boolean).join(' ');
  }

  return [
    sqlType,
    characterClauses,
    nullable ? 'NULL' : 'NOT NULL',
    defaultClause.trim(),
    extra,
    visibility,
    comment,
  ].filter(Boolean).join(' ');
}

function mysqlChangedColumnDefinition(
  field: FieldSchema,
  current: MySqlColumnSnapshot,
  change: string,
): string {
  const defaultClause = field.defaultValue !== undefined
    ? schemaDefaultClause(field, 'mysql')
    : introspectedMySqlDefaultClause(current);
  return mysqlCompleteColumnDefinition(
    /(?:^|, )(?:type|maxLength) changed/.test(change)
      ? fieldTypeToSQL(field, 'mysql')
      : mysqlColumnTypeFromSnapshot(current),
    !field.required,
    defaultClause,
    current,
  );
}

function mysqlCurrentColumnDefinition(
  current: MySqlColumnSnapshot,
): string {
  return mysqlCompleteColumnDefinition(
    mysqlColumnTypeFromSnapshot(current),
    current.isNullable,
    introspectedMySqlDefaultClause(current),
    current,
  );
}

/**
 * Quote all identifiers in scoped PostgreSQL migrations, including keywords.
 * For unscoped PostgreSQL DDL, preserve the existing quoting for names that
 * PostgreSQL would fold or cannot parse as bare identifiers.
 */
function sqlIdentifier(name: string, dialect: Dialect, scoped = false): string {
  if (dialect === 'sqlite' && scoped) return quotePostgresIdentifier(name);
  if (dialect !== 'postgres' || (!scoped && /^[a-z_][a-z0-9_$]*$/.test(name))) return name;
  return quotePostgresIdentifier(name);
}

function sqlTableName(table: string | TableDiff): string {
  if (typeof table === 'string') return table;
  return table.tableSchema
    ? `${quotePostgresIdentifier(table.tableSchema)}.${quotePostgresIdentifier(table.tableName)}`
    : table.tableName;
}

/** The name PostgreSQL stores for an unquoted identifier (ASCII A-Z folded). */
function foldPostgresIdentifier(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * A CLI before 0.2.5 emitted PostgreSQL column names unquoted, so a table it
 * created holds a camelCase column such as idempotencyKey as idempotencykey,
 * and the diff reports the camelCase column missing and the folded one extra.
 * Adding the quoted column would strand the data in an empty duplicate, and
 * a rename cannot be proven to match the field's definition, so stop with
 * the rename for the operator to check and run. When the folded column is
 * also a schema field in the table, or more than one missing column folds to
 * it, no single rename is right, so stop without suggesting one.
 */
function assertNoLegacyFoldedColumns(diff: TableDiff, schema: TableSchema | undefined, dialect: Dialect): void {
  if (dialect !== 'postgres') return;
  const missing = diff.missingColumns ?? [];
  const extra = new Set(diff.extraColumns ?? []);
  const present = new Set(
    Object.entries(schema?.fields ?? {})
      .map(([name, field]) => field.fieldName ?? name)
      .filter((column) => !missing.includes(column)),
  );
  const claims = new Map<string, string[]>();
  for (const column of missing) {
    const folded = foldPostgresIdentifier(column);
    if (folded === column || !(extra.has(folded) || present.has(folded))) continue;
    claims.set(folded, [...(claims.get(folded) ?? []), column]);
  }
  const conflicts = [...claims].filter(([folded, columns]) => present.has(folded) || columns.length > 1);
  if (conflicts.length > 0) {
    throw new Error(
      `Cannot generate PostgreSQL migration for ${diff.tableName}: ` +
        conflicts
          .map(([folded, columns]) => `fields ${[...columns, ...(present.has(folded) ? [folded] : [])].join(', ')} all fold to the existing column ${folded}`)
          .join('; ') +
        '. An earlier CLI may have stored any of them there unquoted; move the data and rename the columns by hand, then generate again.',
    );
  }
  const table = diff.tableSchema ? sqlTableName(diff) : `public.${sqlIdentifier(diff.tableName, dialect)}`;
  const renames = [...claims].map(
    ([folded, [column]]) =>
      `ALTER TABLE ${table} RENAME COLUMN ${sqlIdentifier(folded, dialect)} TO ${sqlIdentifier(column, dialect)};`,
  );
  if (renames.length === 0) return;
  throw new Error(
    `Cannot generate PostgreSQL migration for ${diff.tableName}: an earlier CLI created columns unquoted, so PostgreSQL folded their names. ` +
      `Check each column's type, nullability, uniqueness and indexes against the schema, rename it, then generate again: ${renames.join(' ')}`,
  );
}

export function postgresConstraintIndexName(table: string, column?: string, limit = 63): string {
  const suffix = column === undefined ? '_pkey' : '_key';
  let tableBytes = Buffer.byteLength(table);
  let columnBytes = column === undefined ? 0 : Buffer.byteLength(column);
  const budget = limit - suffix.length - (column === undefined ? 0 : 1);
  // PostgreSQL shortens the longer name component first, keeping the suffix.
  while (tableBytes + columnBytes > budget) {
    if (tableBytes > columnBytes) tableBytes--;
    else columnBytes--;
  }
  const prefix = (name: string, bytes: number) => {
    let result = '';
    for (const character of name) {
      bytes -= Buffer.byteLength(character);
      if (bytes < 0) break;
      result += character;
    }
    return result;
  };
  const tablePrefix = prefix(table, tableBytes);
  return column === undefined ? tablePrefix + suffix : `${tablePrefix}_${prefix(column, columnBytes)}${suffix}`;
}

function postgresConstraintPrefix(diff: TableDiff, dialect: Dialect, column?: string): string {
  return diff.tableSchema === undefined || dialect !== 'postgres' ? '' :
    `CONSTRAINT ${quotePostgresIdentifier(postgresConstraintIndexName(diff.tableName, column, diff.postgresIdentifierLimit))} `;
}

/**
 * Generate CREATE TABLE statement
 */
function generateCreateTableSQL(
  schema: TableSchema,
  dialect: Dialect,
  diff: TableDiff,
): string {
  const columns: string[] = [];
  const scoped = diff.tableSchema !== undefined;

  // Add columns
  for (const [fieldName, field] of Object.entries(schema.fields)) {
    const colName = field.fieldName ?? fieldName;
    const sqlType = fieldTypeToSQL(field, dialect, scoped);
    const parts = [sqlIdentifier(colName, dialect, scoped), sqlType];

    if (field.required) {
      parts.push('NOT NULL');
    }

    if (field.unique) {
      parts.push(`${postgresConstraintPrefix(diff, dialect, colName)}UNIQUE`);
    }

    if (field.defaultValue !== undefined) {
      const defaultVal =
        typeof field.defaultValue === 'string'
          ? escapeSqlString(field.defaultValue, dialect)
          : field.defaultValue;
      parts.push(`DEFAULT ${defaultVal}`);
    }

    columns.push(`  ${parts.join(' ')}`);
  }

  // Add primary key (assume 'id' field is primary)
  const idField = Object.keys(schema.fields).find((f) => f === 'id');
  if (idField) {
    columns.push(`  ${postgresConstraintPrefix(diff, dialect)}PRIMARY KEY (${sqlIdentifier(schema.fields[idField].fieldName ?? 'id', dialect, scoped)})`);
  }

  const ifNotExistsClause = scoped ? '' : 'IF NOT EXISTS ';
  return `CREATE TABLE ${ifNotExistsClause}${sqlTableName(diff)} (\n${columns.join(',\n')}\n);`;
}

function findSchemaForTable(
  schemas: TableSchema[],
  namespace: string,
  diff: TableDiff
): TableSchema | undefined {
  if (diff.tableSchema) return diff.requiredTable;
  return schemas.find((schema) => {
    return (
      schema.modelName === diff.tableName
      || resolvePhysicalTableName(namespace, schema.modelName) === diff.tableName
    );
  });
}

/**
 * Generate ALTER TABLE statements for column changes
 */
function generateAlterTableSQL(
  diff: TableDiff,
  schema: TableSchema,
  dialect: Dialect
): string[] {
  const statements: string[] = [];
  const table = sqlTableName(diff);
  const scoped = diff.tableSchema !== undefined;

  if (dialect === 'mysql') {
    for (const index of diff.changedIndexes ?? []) {
      statements.push(generateDropIndexSQL(diff, index.name, dialect));
    }
  }
  for (const index of diff.rebuiltIndexes ?? []) {
    statements.push(generateDropIndexSQL(diff, index.name, dialect));
  }

  assertNoLegacyFoldedColumns(diff, schema, dialect);

  // Add missing columns
  if (diff.missingColumns) {
    for (const colName of diff.missingColumns) {
      const field = Object.entries(schema.fields).find(
        ([name, f]) => (f.fieldName ?? name) === colName
      )?.[1];
      if (!field) continue;

      const sqlType = fieldTypeToSQL(field, dialect, scoped);
      const parts = [sqlType];
      if (field.required) parts.push('NOT NULL');
      if (field.unique) parts.push(`${postgresConstraintPrefix(diff, dialect, colName)}UNIQUE`);

      statements.push(`ALTER TABLE ${table} ADD COLUMN ${sqlIdentifier(colName, dialect, scoped)} ${parts.join(' ')};`);
    }
  }

  // Drop extra columns (commented out by default for safety)
  if (diff.extraColumns && diff.extraColumns.length > 0) {
    statements.push(
      `-- WARNING: The following columns exist but are not in the schema:`
    );
    for (const colName of diff.extraColumns) {
      statements.push(`-- ALTER TABLE ${table} DROP COLUMN ${sqlIdentifier(colName, dialect, scoped)};`);
    }
  }

  // Handle column changes (NOT NULL, etc)
  if (diff.columnChanges) {
    for (const change of diff.columnChanges) {
      const field = Object.entries(schema.fields).find(
        ([name, candidate]) => (candidate.fieldName ?? name) === change.column,
      )?.[1];
      if (dialect === 'mysql' && field) {
        statements.push(
          `ALTER TABLE ${diff.tableName} MODIFY COLUMN ${change.column} ${
            change.current
              ? mysqlChangedColumnDefinition(field, change.current, change.change)
              : `${fieldTypeToSQL(field, dialect)} ${field.required ? 'NOT NULL' : 'NULL'}${schemaDefaultClause(field, dialect)}`
          };`,
        );
      } else {
        statements.push(
          `-- TODO: Handle column change for ${diff.tableName}.${change.column}: ${change.change}`
        );
      }
    }
  }

  for (const index of diff.missingIndexes ?? []) {
    // On PostgreSQL a mixed-case name is quoted, so it never matches an index
    // an earlier CLI folded and the required definition is always created.
    statements.push(generateCreateIndexSQL(diff, index, dialect, schema));
  }
  for (const index of diff.changedIndexes ?? []) {
    if (dialect !== 'mysql') {
      statements.push(generateDropIndexSQL(diff, index.name, dialect));
    }
    statements.push(generateCreateIndexSQL(diff, {
      name: index.name,
      ...index.required,
    }, dialect, schema));
  }
  for (const index of diff.rebuiltIndexes ?? []) {
    statements.push(generateCreateIndexSQL(diff, {
      name: index.name,
      ...index.required,
    }, dialect, schema));
  }

  return statements;
}

function generateCreateIndexSQL(
  table: string | TableDiff,
  index: { name: string; columns: string[]; unique: boolean; indexType?: string },
  dialect: Dialect,
  schema?: TableSchema,
  knownTextColumns: readonly string[] = [],
  knownPrefixLengths: readonly (number | null)[] = [],
  knownColumnMetadata: readonly (MySqlIndexColumnMetadata | null)[] = [],
): string {
  const scoped = typeof table !== 'string' && table.tableSchema !== undefined;
  const ifNotExists = dialect === 'mysql' || scoped ? '' : 'IF NOT EXISTS ';
  const mysqlIndexType = dialect === 'mysql' && index.indexType
    ? index.indexType.toUpperCase()
    : '';
  if (
    mysqlIndexType &&
    !['BTREE', 'HASH', 'FULLTEXT', 'SPATIAL', 'RTREE'].includes(mysqlIndexType)
  ) {
    throw new Error(
      `Unsupported introspected MySQL index type for ${index.name}: ${index.indexType}`,
    );
  }
  if (
    mysqlIndexType === 'FULLTEXT' ||
    mysqlIndexType === 'SPATIAL' ||
    mysqlIndexType === 'RTREE'
  ) {
    if (index.unique) {
      throw new Error(
        `Unsupported unique MySQL ${mysqlIndexType} index ${index.name}`,
      );
    }
    const keyword = mysqlIndexType === 'FULLTEXT' ? 'FULLTEXT' : 'SPATIAL';
    return `CREATE ${keyword} INDEX ${index.name} ON ${sqlTableName(table)} (${index.columns.join(', ')});`;
  }
  const mysqlTextColumns = new Set(knownTextColumns);
  const mysqlPrefixLengths = new Map<string, number>();
  index.columns.forEach((column, indexPosition) => {
    const prefixLength = knownPrefixLengths[indexPosition];
    if (typeof prefixLength === 'number' && prefixLength > 0) {
      mysqlPrefixLengths.set(column, prefixLength);
    }
  });
  if (dialect === 'mysql' && schema) {
    let indexedKeyBytes = 0;
    for (const [indexPosition, column] of index.columns.entries()) {
      const preservedPrefixLength = mysqlPrefixLengths.get(column);
      if (preservedPrefixLength) {
        indexedKeyBytes += preservedPrefixLength * 4;
        continue;
      }
      const field = Object.entries(schema.fields).find(
        ([fieldName, candidate]) => (candidate.fieldName ?? fieldName) === column,
      )?.[1];
      if (!field) {
        const metadata = knownColumnMetadata[indexPosition];
        if (metadata) {
          if (isUnboundedMySqlTextType(metadata.dataType)) {
            mysqlTextColumns.add(column);
            indexedKeyBytes += 191 * 4;
          }
          // This exact index already existed in the introspected database, so
          // recreating a non-TEXT key part does not require guessing a schema
          // field or revalidating its dialect-specific encoded width.
          continue;
        }
        if (mysqlTextColumns.has(column)) {
          indexedKeyBytes += 191 * 4;
          continue;
        }
        throw new Error(
          `Cannot generate MySQL index ${index.name}: no schema field exists for column ${column}`,
        );
      }
      const physicalType = fieldTypeToSQL(field, dialect);
      if (field?.type === 'string') {
        const length = mysqlVarcharLength(field);
        if (length === null) {
          mysqlTextColumns.add(column);
          indexedKeyBytes += 191 * 4;
        } else {
          if (length > MYSQL_MAX_SAFE_INDEXED_VARCHAR_LENGTH) {
            throw new Error(
              `Cannot generate MySQL index ${index.name} on ${column}: maxLength ${length} exceeds the utf8mb4 full-column index limit ${MYSQL_MAX_SAFE_INDEXED_VARCHAR_LENGTH}`,
            );
          }
          indexedKeyBytes += length * 4;
        }
      } else if (physicalType === 'TEXT') {
        mysqlTextColumns.add(column);
        indexedKeyBytes += 191 * 4;
      } else if (/^(?:INT|INTEGER)$/.test(physicalType)) {
        indexedKeyBytes += 4;
      } else if (/^BIGINT$/.test(physicalType)) {
        indexedKeyBytes += 8;
      } else if (/^BOOLEAN$/.test(physicalType)) {
        indexedKeyBytes += 1;
      } else if (/^(?:DATE|DATETIME|TIMESTAMP|TIME)$/.test(physicalType)) {
        indexedKeyBytes += physicalType === 'DATETIME'
          ? 5
          : physicalType === 'TIMESTAMP'
            ? 4
            : 3;
      } else {
        throw new Error(
          `Cannot generate MySQL index ${index.name}: encoded key size for ${column} (${physicalType}) cannot be proven safe`,
        );
      }
    }
    if (indexedKeyBytes > MYSQL_MAX_SAFE_INDEXED_VARCHAR_LENGTH * 4) {
      throw new Error(
        `Cannot generate MySQL index ${index.name}: encoded key size ${indexedKeyBytes} bytes exceeds the 3072-byte InnoDB limit`,
      );
    }
  }
  if (dialect === 'mysql' && index.unique) {
    const unsafeColumns = index.columns.filter((column) =>
      mysqlTextColumns.has(column) && !mysqlPrefixLengths.has(column)
    );
    if (unsafeColumns.length > 0) {
      throw new Error(
        `Cannot generate unique MySQL index ${index.name} on unbounded TEXT column(s): ${unsafeColumns.join(', ')}`,
      );
    }
  }
  const columns = index.columns.map((column) => {
    if (dialect !== 'mysql') return sqlIdentifier(column, dialect, scoped);
    const preservedPrefixLength = mysqlPrefixLengths.get(column);
    if (preservedPrefixLength) return `${column}(${preservedPrefixLength})`;
    return mysqlTextColumns.has(column) ? `${column}(191)` : column;
  });
  const mysqlUsing = mysqlIndexType ? ` USING ${mysqlIndexType}` : '';
  // SQLite qualifies the index name with its database and names the table unqualified.
  const sqliteSchema = scoped && dialect === 'sqlite' ? (table as TableDiff).tableSchema : undefined;
  const name = sqliteSchema !== undefined ? `${quotePostgresIdentifier(sqliteSchema)}.${quotePostgresIdentifier(index.name)}`
    : scoped ? quotePostgresIdentifier(index.name) : sqlIdentifier(index.name, dialect);
  const target = sqliteSchema !== undefined ? quotePostgresIdentifier((table as TableDiff).tableName) : sqlTableName(table);
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${ifNotExists}${name}${mysqlUsing} ON ${target} (${columns.join(', ')});`;
}

function generateDropIndexSQL(
  table: string | TableDiff,
  indexName: string,
  dialect: Dialect,
): string {
  if (typeof table !== 'string' && table.tableSchema) {
    return `DROP INDEX ${quotePostgresIdentifier(table.tableSchema)}.${quotePostgresIdentifier(indexName)};`;
  }
  return dialect === 'mysql'
    ? `DROP INDEX ${indexName} ON ${sqlTableName(table)};`
    : `DROP INDEX IF EXISTS ${sqlIdentifier(indexName, dialect)};`;
}

function schemaIndexes(schema: TableSchema): Array<{ name: string; columns: string[]; unique: boolean }> {
  return (schema.indexes ?? []).map((index) => ({
    name: index.name,
    columns: index.fields.map((fieldName) => schema.fields[fieldName]?.fieldName ?? fieldName),
    unique: index.unique === true,
  }));
}

function generateKyselyCreateIndex(
  tableName: string,
  index: { name: string; columns: string[]; unique: boolean; indexType?: string },
  dialect: Dialect,
  schema: TableSchema,
  knownTextColumns: readonly string[] = [],
  knownPrefixLengths: readonly (number | null)[] = [],
  knownColumnMetadata: readonly (MySqlIndexColumnMetadata | null)[] = [],
): string {
  if (dialect === 'mysql') {
    return `  await sql\`${escapeJavaScriptTemplateLiteral(generateCreateIndexSQL(tableName, index, dialect, schema, knownTextColumns, knownPrefixLengths, knownColumnMetadata))}\`.execute(db);`;
  }
  const unique = index.unique ? `.unique()` : '';
  return `  await db.schema.createIndex('${index.name}').on('${tableName}').columns(${JSON.stringify(index.columns)})${unique}.execute();`;
}

/**
 * Generate DROP TABLE statement
 */
function generateDropTableSQL(tableName: string, ifExists: boolean = true): string {
  const ifExistsClause = ifExists ? 'IF EXISTS ' : '';
  return `-- DROP TABLE ${ifExistsClause}${tableName}; -- Commented out for safety`;
}

export function generateMigrationStatements(plan: MigrationPlan, schemas: TableSchema[], dialect: Dialect): string[] {
  const statements: string[] = [];
  for (const diff of plan.changes) {
    if (diff.action === 'create') {
      const schema = findSchemaForTable(schemas, plan.namespace, diff);
      if (schema) {
        statements.push(
          generateCreateTableSQL(schema, dialect, diff),
          ...schemaIndexes(schema).map((index) => generateCreateIndexSQL(diff, index, dialect, schema)),
          '',
        );
      }
    } else if (diff.action === 'alter') {
      const schema = findSchemaForTable(schemas, plan.namespace, diff);
      if (schema) {
        const alterStatements = generateAlterTableSQL(diff, schema, dialect);
        statements.push(...alterStatements);
        statements.push('');
      }
    } else if (diff.action === 'drop') {
      statements.push(generateDropTableSQL(sqlTableName(diff)));
      statements.push('');
    }
  }
  return statements;
}

function postgresDo(body: string): string {
  let delimiter = '$migration$';
  while (body.includes(delimiter)) delimiter = delimiter.replace(/\$$/, '_$');
  return `DO ${delimiter}\n${body}\n${delimiter};`;
}

function versionStatements(plan: MigrationPlan, updateTimestamp = true) {
  const tracker = plan.postgresTracker;
  const table = tracker
    ? [tracker.schema, tracker.table].map(quotePostgresIdentifier).join('.')
    : '_superfunctions_schema_versions';
  const key = tracker ? quotePostgresIdentifier(tracker.namespace) : 'namespace';
  const version = tracker ? quotePostgresIdentifier(tracker.version) : 'version';
  const timestamp = tracker ? tracker.timestamp && quotePostgresIdentifier(tracker.timestamp) : 'updated_at';
  const namespace = tracker ? postgresString(plan.namespace) : `'${plan.namespace}'`;
  const where = `WHERE ${key} = ${namespace}`;
  const timestampUpdate = timestamp && updateTimestamp ? `, ${timestamp} = CURRENT_TIMESTAMP` : '';
  const timestampColumn = timestamp ? `, ${timestamp}` : '';
  const update = (value: number) => `UPDATE ${table} SET ${version} = ${value}${timestampUpdate} ${where};`;
  return {
    up: [update(plan.toVersion),
      `INSERT INTO ${table} (${key}, ${version}${timestampColumn}) SELECT ${namespace}, ${plan.toVersion}${timestamp ? ', CURRENT_TIMESTAMP' : ''} WHERE NOT EXISTS (SELECT 1 FROM ${table} ${where});`],
    down: update(plan.fromVersion),
  };
}

/** Prefix of the TEMP table a verified SQLite migration records its passed checks in; never part of a compared catalog. */
export const SQLITE_GUARD_PREFIX = '_superfunctions_authfn_v4_guard_';
const SQLITE_SAVEPOINT = 'superfunctions_authfn_v4';

/** A new timestamp stored the way the tracker already stores it: integer seconds or milliseconds, or SQLite or ISO text. */
function sqliteTimestamp(column: string): string {
  return `CASE typeof(${column}) WHEN 'integer' THEN CASE WHEN ${column} >= 100000000000 ` +
    `THEN CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) ELSE CAST(strftime('%s', 'now') AS INTEGER) END ` +
    `WHEN 'text' THEN CASE WHEN ${column} LIKE '%T%' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE CURRENT_TIMESTAMP END ELSE ${column} END`;
}

/**
 * The verified SQLite AuthFn v4 migration body: check the catalog and tracker, run the proven DDL, check the
 * catalog again, and advance the tracker only when every check passed. The tracker update carries the checks
 * in its own WHERE clause, so a runner that continues after an error still cannot record the new version.
 * A failed check aborts its statement, which stops a runner that stops on errors with its transaction intact
 * for it to roll back. For a runner that continues, the last check (ROLLBACK in a script) finds no record of
 * the earlier ones and rolls the whole transaction back, DDL included.
 */
function sqliteVerifiedStatements(
  plan: MigrationPlan, { down = false, script, updateTimestamp }: { down?: boolean; script: boolean; updateTimestamp: boolean },
): { statements: string[]; applied: string } {
  const check = plan.sqliteVerification!;
  const { tracker } = check;
  const quote = quotePostgresIdentifier;
  const table = `${quote(tracker.schema)}.${quote(tracker.table)}`;
  const [key, version] = [quote(tracker.namespace), quote(tracker.version)];
  const namespace = escapeSqlString(plan.namespace, 'sqlite');
  const [from, to] = down ? [plan.toVersion, plan.fromVersion] : [plan.fromVersion, plan.toVersion];
  const [start, end] = down ? [check.after, check.reverted] : [check.before, check.after];
  // Comparing with the column applies its affinity, so the check reads the version as the tracker stores it.
  const tracked = (value: number) => `(SELECT count(*) = 1 AND min(${version} = ${value}) = 1 FROM ${table} WHERE ${key} = ${namespace})`;
  const fingerprint = createHash('sha256').update(JSON.stringify([plan.namespace, from, to, start, end])).digest('hex').slice(0, 16);
  const guard = `temp.${quote(SQLITE_GUARD_PREFIX + fingerprint)}`;
  const failure = quote('AuthFn SQLite migration verification failed. Roll back, correct the schema and regenerate');
  const passed = (phase: number) => `EXISTS (SELECT 1 FROM ${guard} WHERE phase = ${phase})`;
  const verify = (phase: number, predicate: string, conflict = 'ABORT') =>
    `INSERT OR ${conflict} INTO ${guard} VALUES (${phase}, CASE WHEN ${predicate} THEN 1 END);`;
  const ready = `(${end}) AND ${tracked(from)} AND ${passed(1)}`;
  const timestamp = tracker.timestamp && updateTimestamp
    ? `, ${quote(tracker.timestamp)} = ${sqliteTimestamp(quote(tracker.timestamp))}` : '';
  return {
    statements: [
      `CREATE TABLE ${guard} (phase INTEGER PRIMARY KEY, ${failure} INTEGER NOT NULL);`,
      verify(1, `(${start}) AND ${tracked(from)}`),
      ...down ? check.inverse : check.forward,
      verify(2, ready),
      `UPDATE ${table} SET ${version} = ${to}${timestamp} WHERE ${key} = ${namespace} AND ${ready} AND ${passed(2)};`,
      verify(3, `changes() = 1 AND (${end}) AND ${tracked(to)} AND ${passed(2)}`),
      // Reached after a failed or unpreparable check only by a runner that continues; nothing of the script survives it.
      verify(4, passed(3), script ? 'ROLLBACK' : 'ABORT'),
      `DROP TABLE ${guard};`,
    ],
    // The migration has already applied: the catalog and tracker are at its destination.
    applied: `(${end}) AND ${tracked(to)}`,
  };
}

/** The verified SQLite migration as one SQL script, in a savepoint that also opens a transaction when none is open. */
function sqliteVerifiedScript(plan: MigrationPlan, updateTimestamp: boolean): string[] {
  return [`SAVEPOINT ${SQLITE_SAVEPOINT};`, ...sqliteVerifiedStatements(plan, { script: true, updateTimestamp }).statements,
    `RELEASE ${SQLITE_SAVEPOINT};`];
}

function migrationHeader(plan: MigrationPlan): string[] {
  const comment = (text: string) => `-- ${text.replace(/[\r\n\u2028\u2029]/g, ' ')}`;
  return [comment(`Migration for ${plan.namespace}`), comment(`From version ${plan.fromVersion} to ${plan.toVersion}`)];
}

function kyselyPostgresHistoryReceipt(
  plan: MigrationPlan, statements: string[], down: boolean,
  target: { table: string; key: string; schema: string; record: string; comment: string; error: string; pending: string; atDestination: string },
) {
  const { postgresTracker: tracker, postgresBatch: batch } = plan;
  if (!tracker || !batch) throw new Error('A Kysely migration receipt requires a PostgreSQL batch and tracker.');
  const { table, key, schema, record, comment, error, pending, atDestination } = target;
  const receipts = `${schema}.${quotePostgresIdentifier(postgresHistoryReceiptTable(tracker))}`;
  const oid = `pg_catalog.to_regclass(${postgresString(receipts)})`;
  const namespace = postgresString(plan.namespace);
  const digest = postgresString(createHash('sha256').update(JSON.stringify([batch, plan.namespace, down, statements])).digest('hex'));
  const batchId = postgresString(batch.id);
  const operation = `(${batchId} || ':' || application_oid || ':' || tracker_oid || ':' || ${digest})`;
  const sameBatch = `pg_catalog.split_part(operation, ':', 1) = ${batchId}`;
  const binding = `pg_catalog.split_part(operation, ':', 2) = application_oid AND pg_catalog.split_part(operation, ':', 3) = tracker_oid`;
  const signature = postgresString(postgresHistoryReceiptComment);
  const receiptError = postgresString(`Cannot verify PostgreSQL migration history receipts at ${receipts}`);
  const columns = postgresHistoryReceiptColumns.map((column) => `${column} pg_catalog.text NOT NULL`).join(', ');
  // The writing transaction survives physical row relocation. A later write
  // of the same version has a different xmin.
  const writer = `(SELECT pg_catalog.format('%s/%s', tableoid, xmin) FROM ${table} WHERE ${key} = ${namespace})`;
  return {
    check: `
  IF ${oid} IS NULL THEN
    CREATE TABLE ${receipts} (${columns});
    COMMENT ON TABLE ${receipts} IS ${signature};
  ELSE
    SELECT ${postgresHistoryReceiptMismatch(oid)} INTO receipt_mismatch;
    IF receipt_mismatch IS NOT NULL OR NOT EXISTS (
      SELECT FROM pg_catalog.pg_class WHERE oid = ${oid} AND relkind = 'r' AND relpersistence = 'p'
        AND pg_catalog.obj_description(oid, 'pg_class') = ${signature}) THEN
      RAISE EXCEPTION USING MESSAGE = ${receiptError} || COALESCE(': incompatible ' || receipt_mismatch, '');
    END IF;
  END IF;
  IF EXISTS (SELECT FROM ${receipts} WHERE ${sameBatch} AND NOT (${binding}))
     ${down ? `OR NOT EXISTS (SELECT FROM ${receipts} WHERE ${sameBatch})` : ''} THEN
    RAISE EXCEPTION USING MESSAGE = ${error};
  END IF;
  IF ${atDestination}
     AND EXISTS (SELECT FROM ${receipts} WHERE namespace = ${namespace} AND operation = ${operation} AND tracker_row = ${writer})
     AND ((pg_catalog.to_regclass(${postgresString(record)}) IS NULL AND NOT ${pending})
       OR pg_catalog.obj_description(pg_catalog.to_regclass(${postgresString(record)}), 'pg_class') = ${comment}) THEN
    RETURN;
  END IF;`,
    write: `
  DELETE FROM ${receipts} WHERE namespace = ${namespace} AND ${sameBatch};
  INSERT INTO ${receipts} (namespace, operation, tracker_row) VALUES (${namespace}, ${operation}, ${writer});`,
  };
}

function postgresBatchStatement(plan: MigrationPlan, statements: string[], down = false, recoverKyselyHistory = false): string[] {
  const { postgresBatch: batch, postgresTracker: tracker } = plan;
  if (!batch || !tracker) return statements;
  const [schema, trackerName, key, version] = [tracker.schema, tracker.table, tracker.namespace, tracker.version].map(quotePostgresIdentifier);
  const table = `${schema}.${trackerName}`;
  const record = `${schema}.${quotePostgresIdentifier(postgresBatchTable(tracker))}`;
  const comment = `(${postgresString(postgresBatchComment(tracker) + JSON.stringify(batch) + ':')} || application_oid || ':' || tracker_oid)`;
  const schemaOid = `pg_catalog.to_regnamespace(${postgresString(quotePostgresIdentifier(batch.schema))})::pg_catalog.oid::pg_catalog.text`;
  const recordOid = `pg_catalog.to_regclass(${postgresString(record)})`;
  const current = (namespace: string) => `COALESCE((SELECT ${version} FROM ${table} WHERE ${key} = ${namespace}), 0)`;
  const anyVersion = (predicate: (before: number, after: number) => string) => '(' + batch.members.map(
    ({ namespace, fromVersion, toVersion }) => `${current(postgresString(namespace))} ${down ? predicate(toVersion, fromVersion) : predicate(fromVersion, toVersion)}`,
  ).join(' OR ') + ')';
  const error = postgresString(`Cannot apply PostgreSQL migration batch ${batch.id} for ${plan.namespace} in ${batch.schema} (tracker ${table}): ` +
    'the application schema, batch record or tracker versions changed. Inspect the tracker and regenerate before retrying.');
  const pending = anyVersion((_before, after) => `<> ${after}`);
  const ownVersion = current(postgresString(plan.namespace));
  const before = down ? plan.toVersion : plan.fromVersion;
  const after = down ? plan.fromVersion : plan.toVersion;
  const receipt = recoverKyselyHistory
    ? kyselyPostgresHistoryReceipt(plan, statements, down, { table, key, schema, record, comment, error, pending, atDestination: `${ownVersion} = ${after}` })
    : undefined;
  // One statement works both in autocommit and in a runner's existing transaction.
  const body = `DECLARE
  application_oid pg_catalog.text;
  tracker_oid pg_catalog.text;
  ${receipt ? 'receipt_mismatch pg_catalog.text;' : ''}
BEGIN
  LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE;
  application_oid := ${schemaOid};
  tracker_oid := pg_catalog.to_regclass(${postgresString(table)})::pg_catalog.oid::pg_catalog.text;
  IF application_oid IS NULL OR tracker_oid IS NULL
     OR (${recordOid} IS NOT NULL AND pg_catalog.obj_description(${recordOid}, 'pg_class') IS DISTINCT FROM ${comment})
     OR ${anyVersion((before, after) => `NOT IN (${before}, ${after})`)} THEN
    RAISE EXCEPTION USING MESSAGE = ${error};
  END IF;${receipt?.check ?? ''}
  IF ${ownVersion} <> ${before} THEN
    RAISE EXCEPTION USING MESSAGE = ${error};
  END IF;
  IF ${recordOid} IS NULL THEN
    IF ${anyVersion((before) => `<> ${before}`)} THEN
      RAISE EXCEPTION USING MESSAGE = ${error};
    END IF;
    CREATE TABLE ${record} ();
    EXECUTE pg_catalog.format('COMMENT ON TABLE %s IS %L', ${postgresString(record)}, ${comment});
  END IF;
${statements.join('\n')}
  IF ${ownVersion} <> ${after} OR ${schemaOid} IS DISTINCT FROM application_oid THEN
    RAISE EXCEPTION USING MESSAGE = ${error};
  END IF;
  IF NOT ${pending} THEN
    DROP TABLE ${record};
  END IF;${receipt?.write ?? ''}
END;`;
  return [postgresDo(body)];
}

// ============================================================================
// Drizzle Migration Generator
// ============================================================================

export interface DrizzleMigrationFile {
  filename: string;
  content: string;
}

/**
 * Generate Drizzle migration file from migration plan
 */
export function generateDrizzleMigration(
  plan: MigrationPlan,
  schemas: TableSchema[],
  dialect: Dialect
): DrizzleMigrationFile {
  const timestamp = Date.now();
  const filename = `${timestamp}_${plan.namespace}_v${plan.toVersion}.sql`;

  if (plan.sqliteVerification) {
    // Drizzle's migrator runs one statement per breakpoint, inside its own transaction, and stops on the first error.
    const breakpoint = '--> statement-breakpoint';
    const statements = sqliteVerifiedScript(plan, false);
    if (statements.some((statement) => statement.includes(breakpoint))) {
      throw new Error(`Cannot render the SQLite AuthFn migration for ${plan.namespace} for Drizzle: a statement contains "${breakpoint}".`);
    }
    return { filename, content: [...migrationHeader(plan), statements.join(`\n${breakpoint}\n`)].join('\n') };
  }
  const statements = [
    `-- Migration for ${plan.namespace}`, `-- From version ${plan.fromVersion} to ${plan.toVersion}`, '',
    ...postgresBatchStatement(plan, [...generateMigrationStatements(plan, schemas, dialect),
      '-- Update schema version', ...versionStatements(plan, false).up]),
  ];

  return {
    filename,
    content: statements.join('\n'),
  };
}

// ============================================================================
// Prisma Migration Generator
// ============================================================================

export interface PrismaMigrationFile {
  filename: string;
  content: string;
}

/**
 * Generate Prisma migration file from migration plan
 */
export function generatePrismaMigration(
  plan: MigrationPlan,
  schemas: TableSchema[],
  dialect: Dialect
): PrismaMigrationFile {
  const timestamp = Date.now();
  const filename = `${timestamp}_${plan.namespace}_v${plan.toVersion}`;

  const statements = plan.sqliteVerification
    // prisma migrate deploy runs the script without a transaction of its own; the script's savepoint opens one.
    ? [...migrationHeader(plan), ...sqliteVerifiedScript(plan, true)]
    : [
      `-- Migration for ${plan.namespace}`, `-- From version ${plan.fromVersion} to ${plan.toVersion}`, '',
      ...postgresBatchStatement(plan, [...generateMigrationStatements(plan, schemas, dialect),
        '-- Update schema version', ...versionStatements(plan).up]),
    ];

  return {
    filename: `${filename}/migration.sql`,
    content: statements.join('\n'),
  };
}

// ============================================================================
// Kysely Migration Generator
// ============================================================================

export interface KyselyMigrationFile {
  filename: string;
  content: string;
}

function scopedPostgresKyselyStatements(diff: TableDiff, schema: TableSchema): { up: string[]; down: string[] } {
  const table = sqlTableName(diff);
  if (diff.action === 'create') {
    return {
      up: [generateCreateTableSQL(schema, 'postgres', diff),
        ...schemaIndexes(schema).map((index) => generateCreateIndexSQL(diff, index, 'postgres', schema))],
      down: [`DROP TABLE ${table};`],
    };
  }
  const down = [
    ...(diff.missingIndexes ?? []).map((index) => generateDropIndexSQL(diff, index.name, 'postgres')),
    ...(diff.changedIndexes ?? []).flatMap(({ name, current }) => [
      generateDropIndexSQL(diff, name, 'postgres'),
      generateCreateIndexSQL(diff, { name, ...current }, 'postgres', schema),
    ]),
    ...(diff.missingColumns ?? []).map((column) => `ALTER TABLE ${table} DROP COLUMN ${quotePostgresIdentifier(column)};`),
  ];
  return { up: generateAlterTableSQL(diff, schema, 'postgres'), down };
}

/**
 * Generate Kysely TypeScript migration file from migration plan
 */
export function generateKyselyMigration(
  plan: MigrationPlan,
  schemas: TableSchema[],
  dialect: Dialect
): KyselyMigrationFile {
  const timestamp = Date.now();
  const filename = `${timestamp}_${plan.namespace}_v${plan.toVersion}.ts`;

  const upStatements: string[] = [];
  const downStatements: string[] = [];
  const batchDown: string[] = [];
  let usesRawSql = dialect === 'mysql';

  if (plan.sqliteVerification) {
    // A failed check throws; the savepoint undoes this migration even when the migrator runs it outside a transaction.
    // Kysely's SQLite Migrator records its history after the migration commits: a retry after a failed history write
    // finds the migration already applied and returns, so the history can be completed.
    const render = ({ statements, applied }: { statements: string[]; applied: string }) => [
      `  const applied = await sql<{ done: number }>\`SELECT CASE WHEN ${escapeJavaScriptTemplateLiteral(applied)} THEN 1 ELSE 0 END AS done\`.execute(db);`,
      '  if (Number(applied.rows[0]?.done) === 1) return;',
      `  await sql\`SAVEPOINT ${SQLITE_SAVEPOINT}\`.execute(db);`,
      '  try {',
      ...statements.map((statement) => `    await sql\`${escapeJavaScriptTemplateLiteral(statement)}\`.execute(db);`),
      `    await sql\`RELEASE ${SQLITE_SAVEPOINT}\`.execute(db);`,
      '  } catch (error) {',
      `    await sql\`ROLLBACK TO ${SQLITE_SAVEPOINT}\`.execute(db);`,
      `    await sql\`RELEASE ${SQLITE_SAVEPOINT}\`.execute(db);`,
      '    throw error;',
      '  }',
    ];
    usesRawSql = true;
    upStatements.push(...migrationHeader(plan).map((line) => `  //${line.slice(2)}`),
      ...render(sqliteVerifiedStatements(plan, { script: false, updateTimestamp: true })));
    downStatements.push(...render(sqliteVerifiedStatements(plan, { down: true, script: false, updateTimestamp: true })));
    return migrationFile();
  }

  for (const diff of plan.changes) {
    if (dialect === 'postgres' && diff.tableSchema && diff.action !== 'drop') {
      const schema = findSchemaForTable(schemas, plan.namespace, diff);
      if (schema) {
        const { up, down } = scopedPostgresKyselyStatements(diff, schema);
        const render = (sql: string) => sql.startsWith('--')
          ? `  // ${sql.slice(3).replace(/[\r\n]/g, ' ')}`
          : `  await sql\`${escapeJavaScriptTemplateLiteral(sql)}\`.execute(db);`;
        if (plan.postgresBatch) {
          batchDown.push(...down);
        } else {
          upStatements.push(...up.map(render));
          downStatements.push(...down.map(render));
        }
        usesRawSql = true;
      }
      continue;
    }
    if (diff.action === 'create') {
      const schema = findSchemaForTable(schemas, plan.namespace, diff);
      if (schema) {
        // Up: create table
        upStatements.push(
          `  await db.schema.createTable('${diff.tableName}')`,
        );

        for (const [fieldName, field] of Object.entries(schema.fields)) {
          const colName = field.fieldName ?? fieldName;
          const sqlType = fieldTypeToSQL(field, dialect);

          let chainBuilder = `    .addColumn('${colName}', '${sqlType.toLowerCase()}'`;
          if (field.required) chainBuilder += `, (col) => col.notNull()`;
          chainBuilder += `)`;
          upStatements.push(chainBuilder);
        }

        upStatements.push(`    .execute();`);

        for (const index of schemaIndexes(schema)) {
          upStatements.push(generateKyselyCreateIndex(
            diff.tableName,
            index,
            dialect,
            schema,
          ));
        }

        // Down: drop table
        downStatements.push(`  await db.schema.dropTable('${diff.tableName}').execute();`);
      }
    } else if (diff.action === 'alter') {
      const schema = findSchemaForTable(schemas, plan.namespace, diff);
      const dropAddedColumns: string[] = [];
      const revertChangedColumns: string[] = [];
      const restoreRebuiltIndexes: string[] = [];
      assertNoLegacyFoldedColumns(diff, schema, dialect);
      if (schema && diff.missingColumns) {
        for (const colName of diff.missingColumns) {
          const field = Object.entries(schema.fields).find(
            ([name, f]) => (f.fieldName ?? name) === colName
          )?.[1];
          if (!field) continue;

          const sqlType = fieldTypeToSQL(field, dialect);
          upStatements.push(
            `  await db.schema.alterTable('${diff.tableName}').addColumn('${colName}', '${sqlType.toLowerCase()}', (col) => ${field.required ? 'col.notNull()' : 'col'}).execute();`
          );
          dropAddedColumns.push(
            `  await db.schema.alterTable('${diff.tableName}').dropColumn('${colName}').execute();`
          );
        }
      }
      if (dialect === 'mysql') {
        for (const index of diff.changedIndexes ?? []) {
          upStatements.push(
            `  await db.schema.dropIndex('${index.name}').on('${diff.tableName}').execute();`,
          );
        }
      }
      for (const index of diff.rebuiltIndexes ?? []) {
        upStatements.push(
          dialect === 'mysql'
            ? `  await db.schema.dropIndex('${index.name}').on('${diff.tableName}').execute();`
            : `  await db.schema.dropIndex('${index.name}').execute();`,
        );
      }
      for (const change of diff.columnChanges ?? []) {
        if (!schema) continue;
        const field = Object.entries(schema.fields).find(
          ([name, candidate]) => (candidate.fieldName ?? name) === change.column,
        )?.[1];
        if (dialect === 'mysql' && field && change.current) {
          const upSql = `ALTER TABLE ${diff.tableName} MODIFY COLUMN ${change.column} ${mysqlChangedColumnDefinition(field, change.current, change.change)}`;
          const downSql = `ALTER TABLE ${diff.tableName} MODIFY COLUMN ${change.column} ${mysqlCurrentColumnDefinition(change.current)}`;
          upStatements.push(
            `  await sql\`${escapeJavaScriptTemplateLiteral(upSql)}\`.execute(db);`,
          );
          revertChangedColumns.push(
            `  await sql\`${escapeJavaScriptTemplateLiteral(downSql)}\`.execute(db);`,
          );
        }
      }
      for (const index of diff.missingIndexes ?? []) {
        if (!schema) continue;
        upStatements.push(generateKyselyCreateIndex(
          diff.tableName,
          index,
          dialect,
          schema,
        ));
        downStatements.push(
          dialect === 'mysql'
            ? `  await db.schema.dropIndex('${index.name}').on('${diff.tableName}').execute();`
            : `  await db.schema.dropIndex('${index.name}').execute();`,
        );
      }
      for (const index of diff.changedIndexes ?? []) {
        if (!schema) continue;
        const drop = dialect === 'mysql'
          ? `  await db.schema.dropIndex('${index.name}').on('${diff.tableName}').execute();`
          : `  await db.schema.dropIndex('${index.name}').execute();`;
        if (dialect !== 'mysql') {
          upStatements.push(drop);
        }
        upStatements.push(generateKyselyCreateIndex(
          diff.tableName,
          { name: index.name, ...index.required },
          dialect,
          schema,
        ));
        downStatements.push(drop);
        restoreRebuiltIndexes.push(generateKyselyCreateIndex(
          diff.tableName,
          { name: index.name, ...index.current },
          dialect,
          schema,
          index.current.textColumns,
          index.current.prefixLengths,
          index.current.columnMetadata,
        ));
      }
      for (const index of diff.rebuiltIndexes ?? []) {
        if (!schema) continue;
        upStatements.push(generateKyselyCreateIndex(
          diff.tableName,
          { name: index.name, ...index.required },
          dialect,
          schema,
        ));
        downStatements.push(
          dialect === 'mysql'
            ? `  await db.schema.dropIndex('${index.name}').on('${diff.tableName}').execute();`
            : `  await db.schema.dropIndex('${index.name}').execute();`,
        );
        restoreRebuiltIndexes.push(generateKyselyCreateIndex(
          diff.tableName,
          { name: index.name, ...index.current },
          dialect,
          schema,
          index.current.textColumns,
          index.current.prefixLengths,
          index.current.columnMetadata,
        ));
      }
      downStatements.push(...revertChangedColumns);
      downStatements.push(...restoreRebuiltIndexes);
      // Rollbacks must remove dependent indexes before their newly added
      // columns. PostgreSQL may auto-drop the index with the column, while
      // other dialects can reject the column drop outright.
      downStatements.push(...dropAddedColumns);
    } else if (diff.action === 'drop') {
      upStatements.push(`  // await db.schema.dropTable('${diff.tableName}').execute();`);
      downStatements.push(`  // Recreate ${diff.tableName} if needed`);
    }
  }

  // Add schema version updates
  if (plan.postgresTracker) {
    const { up, down } = versionStatements(plan);
    const render = (sql: string) => `  await sql\`${escapeJavaScriptTemplateLiteral(sql)}\`.execute(db);`;
    if (plan.postgresBatch) {
      upStatements.push(...postgresBatchStatement(plan, [...generateMigrationStatements(plan, schemas, dialect), '-- Update schema version', ...up], false, true).map(render));
      downStatements.push(...postgresBatchStatement(plan, [...batchDown, down], true, true).map(render));
    } else {
      upStatements.push('', '  // Update schema version', ...up.map(render));
      downStatements.push('', '  // Revert schema version', render(down));
    }
    usesRawSql = true;
    return migrationFile();
  }
  upStatements.push(``);
  upStatements.push(`  // Update schema version`);
  upStatements.push(`  await db.insertInto('_superfunctions_schema_versions')`);
  upStatements.push(`    .values({`);
  upStatements.push(`      namespace: '${plan.namespace}',`);
  upStatements.push(`      version: ${plan.toVersion},`);
  upStatements.push(`      updated_at: new Date(),`);
  upStatements.push(`    })`);
  if (dialect === 'mysql') {
    upStatements.push(`    .onDuplicateKeyUpdate({`);
    upStatements.push(`      version: ${plan.toVersion},`);
    upStatements.push(`      updated_at: new Date(),`);
    upStatements.push(`    })`);
  } else {
    upStatements.push(`    .onConflict((oc) => oc.column('namespace').doUpdateSet({`);
    upStatements.push(`      version: ${plan.toVersion},`);
    upStatements.push(`      updated_at: new Date(),`);
    upStatements.push(`    }))`);
  }
  upStatements.push(`    .execute();`);

  downStatements.push(``);
  downStatements.push(`  // Revert schema version`);
  downStatements.push(
    `  await db.updateTable('_superfunctions_schema_versions')`
  );
  downStatements.push(`    .set({ version: ${plan.fromVersion}, updated_at: new Date() })`);
  downStatements.push(`    .where('namespace', '=', '${plan.namespace}')`);
  downStatements.push(`    .execute();`);
  return migrationFile();

  function migrationFile(): KyselyMigrationFile {
    const content = `import { Kysely${usesRawSql ? ', sql' : ''} } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
${upStatements.join('\n')}
}

export async function down(db: Kysely<any>): Promise<void> {
${downStatements.join('\n')}
}
`;

    return { filename, content };
  }
}

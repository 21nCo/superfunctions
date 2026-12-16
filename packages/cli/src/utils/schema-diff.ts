import type { TableSchema, FieldSchema } from '@superfunctions/db';
import type { DatabaseTable, PostgresMigrationBatch, PostgresVersionTracker } from './introspection.js';
import {
  databaseStringLength,
  isUnboundedMySqlTextType,
  mysqlFixedKeyBytes,
  mysqlIndexKeyBudget,
  mysqlVarcharLength,
  satisfiesUnboundedMySqlString,
} from './mysql-types.js';

/**
 * Convert string to snake_case
 */
export function toSnakeCase(str: string): string {
  return str
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/^_/, '');
}

export function resolvePhysicalTableName(namespace: string, modelName: string): string {
  const normalizedNamespace = toSnakeCase(namespace);
  const normalizedModelName = toSnakeCase(modelName);

  if (!normalizedNamespace || normalizedModelName.startsWith(`${normalizedNamespace}_`)) {
    return normalizedModelName;
  }

  return `${normalizedNamespace}_${normalizedModelName}`;
}

export function indexPhysicalTables(namespace: string, tables: TableSchema[], strict = false) {
  const indexed = new Map<string, TableSchema>();
  for (const table of tables) {
    const name = resolvePhysicalTableName(namespace, table.modelName);
    const previous = indexed.get(name);
    if (strict && previous) {
      throw new Error(`Cannot plan PostgreSQL table ${name}: models ${previous.modelName} and ${table.modelName} in ${namespace} resolve to the same table. Correct the model names and retry.`);
    }
    indexed.set(name, table);
  }
  if (strict) {
    for (const table of tables) {
      const physical = indexed.get(table.modelName);
      if (physical && physical !== table) {
        throw new Error(`Cannot plan PostgreSQL table ${table.modelName}: models ${table.modelName} and ${physical.modelName} in ${namespace} conflict. Correct the model names and retry.`);
      }
    }
  }
  return indexed;
}

/**
 * Map FieldSchema type to generic SQL type for comparison
 */
function mapFieldTypeToSQLType(
  field: FieldSchema,
  dialect?: DatabaseTable['columns'][number]['dialect'],
): string {
  if (field.type === 'date' || field.type === 'datetime') {
    switch (resolveDateStorageType(field)) {
      case 'timestamp':
      case 'timestamptz':
        return dialect === 'sqlite' ? 'integer' : 'timestamp';
      case 'iso-text':
        return 'text';
      case 'epoch-ms-integer':
        return 'integer';
      case 'epoch-ms-bigint':
        return dialect === 'sqlite' ? 'integer' : 'bigint';
    }
  }

  switch (field.type) {
    case 'string': return 'text';
    case 'number': return 'integer';
    case 'bigint': return dialect === 'sqlite' ? 'blob' : 'bigint';
    case 'boolean': return dialect === 'sqlite' ? 'integer' : 'boolean';
    case 'json': return dialect === 'sqlite' ? 'text' : 'json';
    default: return 'text';
  }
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
 * Normalize column type from database for comparison
 */
function normalizeColumnType(dbType: string): string {
  const lower = dbType.toLowerCase();
  // Normalize common type variations
  if (lower.includes('char') || lower.includes('text')) return 'text';
  if (lower.includes('int') && !lower.includes('bigint')) return 'integer';
  if (lower.includes('bigint')) return 'bigint';
  if (lower.includes('bool')) return 'boolean';
  if (lower.includes('timestamp') || lower.includes('datetime')) return 'timestamp';
  if (lower.includes('json')) return 'json';
  return lower;
}


export interface SchemaDiff {
  missing: string[]; // tables that should exist but don't
  extra: string[]; // tables that exist but shouldn't
  mismatched: Array<{
    table: string;
    reason: string;
  }>;
}

export interface MySqlIndexColumnMetadata {
  dataType: string;
  columnType?: string;
  maxLength?: number | null;
}

export interface LibrarySchemaRequirement {
  namespace: string;
  version: number;
  tables: TableSchema[];
}

export interface TableDiff {
  tableName: string;
  tableSchema?: string;
  postgresIdentifierLimit?: number;
  requiredTable?: TableSchema;
  action: 'create' | 'alter' | 'drop';
  missingColumns?: string[];
  extraColumns?: string[];
  columnChanges?: Array<{
    column: string;
    change: string;
    current?: {
      dataType: string;
      columnType?: string;
      maxLength?: number | null;
      extra?: string | null;
      generationExpression?: string | null;
      isVisible?: boolean;
      characterSet?: string | null;
      collation?: string | null;
      comment?: string | null;
      isNullable: boolean;
      defaultValue?: string | null;
    };
  }>;
  missingIndexes?: Array<{
    name: string;
    columns: string[];
    unique: boolean;
  }>;
  changedIndexes?: Array<{
    name: string;
    current: {
      /** The catalog definition that restores a replaced SQLite index, qualified with its database. */
      sqliteDefinition?: string;
      columns: string[];
      unique: boolean;
      textColumns?: string[];
      prefixLengths?: Array<number | null>;
      columnMetadata?: Array<MySqlIndexColumnMetadata | null>;
      indexType?: string;
    };
    required: { columns: string[]; unique: boolean };
  }>;
  rebuiltIndexes?: Array<{
    name: string;
    current: {
      columns: string[];
      unique: boolean;
      textColumns?: string[];
      prefixLengths?: Array<number | null>;
      columnMetadata?: Array<MySqlIndexColumnMetadata | null>;
      indexType?: string;
    };
    required: { columns: string[]; unique: boolean };
  }>;
}

export interface MigrationPlan {
  namespace: string;
  fromVersion: number;
  toVersion: number;
  changes: TableDiff[];
  postgresTracker?: PostgresVersionTracker;
  postgresBatch?: PostgresMigrationBatch;
  sqliteVerification?: SQLiteApplyVerification;
}

/** The proven SQLite AuthFn v4 DDL and the catalog checks its migration evaluates inside the apply transaction. */
export interface SQLiteApplyVerification {
  forward: string[];
  inverse: string[];
  /** SQL predicates that hold only when the catalog matches its state before forward, after forward, and after inverse. */
  before: string;
  after: string;
  reverted: string;
  tracker: { schema: string; table: string; namespace: string; version: string; timestamp?: string };
  /** Folded names of the tables the upgrade changes or writes: the token table, the tracker and every planned table. */
  affectedTables: string[];
  /** Folded names of the indexes the upgrade creates or replaces. */
  indexes: string[];
  /** Folded names of the tables with a foreign key to an affected table. */
  children: string[];
}

/**
 * Compare required schemas against current state
 */
export function diffSchemas(
  required: LibrarySchemaRequirement[],
  currentVersions: Record<string, number>
): Record<string, { required: number; current: number; status: 'outdated' | 'up-to-date' | 'not-installed' }> {
  const result: Record<string, any> = {};

  for (const req of required) {
    const current = currentVersions[req.namespace] ?? 0;
    result[req.namespace] = {
      required: req.version,
      current,
      status: current === 0 ? 'not-installed' : current < req.version ? 'outdated' : 'up-to-date',
    };
  }

  return result;
}

/**
 * Compare required table schemas against current database tables
 */
export function diffTables(
  required: TableSchema[],
  current: DatabaseTable[],
  namespace: string,
  options: { preserveUnboundedMySqlStringColumnLengths?: ReadonlyMap<string, number>; physicalTables?: Map<string, TableSchema> } = {},
): TableDiff[] {
  const diffs: TableDiff[] = [];
  const currentMap = new Map(current.map((t) => [t.name, t]));

  // Map required tables to their actual DB names (namespace_snake_case)
  const requiredMap = options.physicalTables ?? indexPhysicalTables(namespace, required);

  // Check for missing tables (need to create)
  for (const [dbName, _reqTable] of requiredMap.entries()) {
    if (!currentMap.has(dbName)) {
      diffs.push({
        tableName: dbName,
        action: 'create',
      });
    }
  }

  // Check for extra tables (might want to drop)
  for (const curTable of current) {
    if (!requiredMap.has(curTable.name)) {
      diffs.push({
        tableName: curTable.name,
        action: 'drop',
      });
    }
  }

  // Check for schema mismatches (need to alter)
  for (const [dbName, reqTable] of requiredMap.entries()) {
    const curTable = currentMap.get(dbName);
    if (!curTable) continue;

    const missingColumns: string[] = [];
    const extraColumns: string[] = [];
    const columnChanges: NonNullable<TableDiff['columnChanges']> = [];
    const requiredIndexes = (reqTable.indexes ?? []).map((requiredIndex) => ({
        name: requiredIndex.name,
        columns: requiredIndex.fields.map((fieldName) =>
          reqTable.fields[fieldName]?.fieldName ?? fieldName
        ),
        unique: requiredIndex.unique === true,
      }));
    const missingIndexes = requiredIndexes.filter(
      (requiredIndex) => !curTable.indexes.some(
        (currentIndex) => currentIndex.name === requiredIndex.name,
      ),
    );
    const changedIndexes = requiredIndexes.flatMap((requiredIndex) => {
      const currentIndex = curTable.indexes.find(
        (candidate) => candidate.name === requiredIndex.name,
      );
      if (!currentIndex) return [];
      const sameColumns =
        currentIndex.columns.length === requiredIndex.columns.length &&
        currentIndex.columns.every(
          (column, index) => column === requiredIndex.columns[index],
        );
      const currentIndexType = currentIndex.indexType?.toUpperCase();
      const hasDefaultIndexType = !currentIndexType || currentIndexType === 'BTREE';
      if (
        sameColumns &&
        currentIndex.isUnique === requiredIndex.unique &&
        hasDefaultIndexType
      ) return [];
      const currentTextColumns = currentIndex.columns.filter((column) => {
        const currentColumn = curTable.columns.find(
          (candidate) => candidate.columnName === column,
        );
        return currentColumn
          ? isUnboundedMySqlTextType(currentColumn.dataType)
          : false;
      });
      const currentColumnMetadata = currentIndex.columns.map((column) => {
        const currentColumn = curTable.columns.find(
          (candidate) => candidate.columnName === column,
        );
        return currentColumn
          ? {
              dataType: currentColumn.dataType,
              ...(currentColumn.columnType
                ? { columnType: currentColumn.columnType }
                : {}),
              ...(currentColumn.maxLength !== undefined
                ? { maxLength: currentColumn.maxLength }
                : {}),
            }
          : null;
      });
      return [{
        name: requiredIndex.name,
        current: {
          columns: [...currentIndex.columns],
          unique: currentIndex.isUnique,
          ...(currentTextColumns.length > 0 ? { textColumns: currentTextColumns } : {}),
          ...(currentIndex.prefixLengths?.some((length) => length !== null)
            ? { prefixLengths: [...currentIndex.prefixLengths] }
            : {}),
          ...(currentIndex.indexType
            ? { indexType: currentIndex.indexType }
            : {}),
          ...(currentColumnMetadata.some((metadata) => metadata !== null)
            ? { columnMetadata: currentColumnMetadata }
            : {}),
        },
        required: {
          columns: [...requiredIndex.columns],
          unique: requiredIndex.unique,
        },
      }];
    });
    const isLocalForeignKey = (constraint: DatabaseTable['constraints'][number]) =>
      constraint.type === 'FOREIGN KEY' &&
      constraint.tableName === dbName &&
      (
        !curTable.schema ||
        !constraint.tableSchema ||
        constraint.tableSchema === curTable.schema
      );
    const isInboundForeignKey = (constraint: DatabaseTable['constraints'][number]) =>
      constraint.type === 'FOREIGN KEY' &&
      constraint.referencedTable === dbName &&
      (
        !curTable.schema ||
        !constraint.referencedTableSchema ||
        constraint.referencedTableSchema === curTable.schema
      );
    const indexStartsWith = (indexColumns: string[], dependencyColumns: string[]) =>
      dependencyColumns.length > 0 &&
      dependencyColumns.every(
        (column, position) => indexColumns[position] === column,
      );
    const constrainedIndexChanges = curTable.columns.some(
      (column) => column.dialect === 'mysql',
    )
      ? changedIndexes.filter((index) => curTable.constraints.some(
          (constraint) =>
            (isLocalForeignKey(constraint) &&
              indexStartsWith(index.current.columns, constraint.columns)) ||
            (isInboundForeignKey(constraint) &&
              indexStartsWith(
                index.current.columns,
                constraint.referencedColumns ?? [],
              )),
        ))
      : [];
    if (constrainedIndexChanges.length > 0) {
      throw new Error(
        `Cannot generate MySQL index change for ${dbName}: foreign-key supporting indexes must be migrated explicitly: ${constrainedIndexChanges
          .map((index) => index.name)
          .join(', ')}`,
      );
    }

    const curColMap = new Map(curTable.columns.map((c) => [c.columnName, c]));
    const reqFieldMap = reqTable.fields;

    // Check for missing columns
    for (const [fieldName, fieldSchema] of Object.entries(reqFieldMap)) {
      const colName = fieldSchema.fieldName ?? fieldName;
      if (!curColMap.has(colName)) {
        missingColumns.push(colName);
      } else {
        // Check for type/constraint changes
        const curCol = curColMap.get(colName)!;
        const changes: string[] = [];

        // Check for type changes
        // Map FieldSchema types to SQL types for comparison
        const expectedType = mapFieldTypeToSQLType(fieldSchema, curCol.dialect);
        // MySQL stores BOOLEAN as TINYINT(1) and reports that column type.
        // TINYINT(1) is also a valid integer column (the 1 is display width
        // only), so read it as boolean only for boolean schema fields.
        const actualType =
          curCol.dialect === 'mysql' &&
          fieldSchema.type === 'boolean' &&
          /^tinyint\s*\(\s*1\s*\)$/i.test(curCol.columnType?.trim() ?? '')
            ? 'boolean'
            : normalizeColumnType(curCol.dataType);

        if (expectedType !== actualType) {
          changes.push(`type changed from ${actualType} to ${expectedType}`);
        }

        if (curCol.dialect === 'mysql' && fieldSchema.type === 'string') {
          // Validate even when the database already has the same declared
          // width; otherwise an oversized schema can bypass every generator.
          const desiredLength = mysqlVarcharLength(fieldSchema);
          const actualLength = databaseStringLength(curCol);
          const legacyTargetLength =
            options.preserveUnboundedMySqlStringColumnLengths?.get(`${dbName}.${colName}`);
          const preserveLegacyText =
            legacyTargetLength === desiredLength &&
            isUnboundedMySqlTextType(curCol.dataType) &&
            desiredLength !== null;
          const unboundedTextMatches =
            desiredLength === null && satisfiesUnboundedMySqlString(curCol.dataType);
          if (actualLength !== desiredLength && !preserveLegacyText && !unboundedTextMatches) {
            changes.push(
              `maxLength changed from ${actualLength ?? 'unbounded'} to ${desiredLength ?? 'unbounded'}`,
            );
          }
        }

        if (fieldSchema.required && curCol.isNullable) {
          changes.push('changed to NOT NULL');
        }
        if (!fieldSchema.required && !curCol.isNullable) {
          changes.push('changed to NULLABLE');
        }

        if (changes.length > 0) {
          columnChanges.push({
            column: colName,
            change: changes.join(', '),
            current: {
              dataType: curCol.dataType,
              columnType: curCol.columnType,
              maxLength: curCol.maxLength,
              extra: curCol.extra,
              generationExpression: curCol.generationExpression,
              isVisible: curCol.isVisible,
              characterSet: curCol.characterSet,
              collation: curCol.collation,
              comment: curCol.comment,
              isNullable: curCol.isNullable,
              defaultValue: curCol.defaultValue,
            },
          });
        }
      }
    }

    // Check for extra columns
    for (const curCol of curTable.columns) {
      const found = Object.entries(reqFieldMap).some(
        ([fieldName, fieldSchema]) => (fieldSchema.fieldName ?? fieldName) === curCol.columnName
      );
      if (!found) {
        extraColumns.push(curCol.columnName);
      }
    }

    const changedMySqlColumns = new Set(
      columnChanges
        .filter((change) =>
          change.current &&
          curColMap.get(change.column)?.dialect === 'mysql' &&
          /(?:^|, )(?:type|maxLength) changed/.test(change.change)
        )
        .map((change) => change.column),
    );
    const changedIndexNames = new Set(changedIndexes.map((index) => index.name));
    // A width-only VARCHAR widening keeps every full-column index on the
    // column: one MODIFY COLUMN statement rebuilds it in place, so a unique
    // index never stops enforcing uniqueness (if the key budget below fits).
    const widenedVarcharColumns = new Set(columnChanges.filter((change) => {
      const widening = /^maxLength changed from (\d+) to (\d+)$/.exec(change.change);
      return widening && /^varchar$/i.test(change.current?.dataType.trim() ?? '') && Number(widening[2]) >= Number(widening[1]);
    }).map((change) => change.column));
    const keepsIndexThroughWidening = (index: DatabaseTable['indexes'][number]) =>
      (!index.indexType || index.indexType.toUpperCase() === 'BTREE') &&
      index.columns.every((column, position) => index.prefixLengths?.[position] == null &&
        /^(?:var)?char$/i.test(curColMap.get(column)?.dataType.trim() ?? '') &&
        (!changedMySqlColumns.has(column) || widenedVarcharColumns.has(column)));
    const unpreservedIndexDependencies = curTable.indexes.filter((index) =>
      index.columns.some((column) => changedMySqlColumns.has(column)) &&
      (
        index.name.toUpperCase() === 'PRIMARY' ||
        !requiredIndexes.some((requiredIndex) => requiredIndex.name === index.name)
      )
    );
    if (unpreservedIndexDependencies.length > 0) {
      throw new Error(
        `Cannot generate MySQL column change for ${dbName}: dependent indexes are not safely represented by the required schema: ${unpreservedIndexDependencies
          .map((index) => index.name)
          .join(', ')}`,
      );
    }
    const foreignKeyDependencies = curTable.constraints.filter((constraint) =>
      (
        (
          isLocalForeignKey(constraint) &&
          constraint.columns.some((column) => changedMySqlColumns.has(column))
        ) ||
        (
          isInboundForeignKey(constraint) &&
          (constraint.referencedColumns ?? []).some(
            (column) => changedMySqlColumns.has(column),
          )
        )
      )
    );
    if (foreignKeyDependencies.length > 0) {
      throw new Error(
        `Cannot generate MySQL column change for ${dbName}: foreign-key dependencies must be migrated explicitly: ${foreignKeyDependencies
          .map((constraint) => `${constraint.tableName}.${constraint.name}`)
          .join(', ')}`,
      );
    }
    // Size each final key on a changed column against the InnoDB budget before
    // any DDL. String parts: declared width (TEXT: the 191-character prefix)
    // in the character set MODIFY COLUMN keeps, the column's own or else the
    // table default (unknown: utf8mb4). Other parts: the physical type of an
    // unchanged column, else the emitted type. Refuse what cannot be sized or modelled.
    const budget = mysqlIndexKeyBudget(curTable);
    const keyPartBytes = (column: string): number => {
      const field = Object.entries(reqFieldMap).find(([name, f]) => (f.fieldName ?? name) === column)?.[1];
      const type = field && (/^date(?:time)?$/.test(field.type)
        ? ({ timestamp: 'datetime', timestamptz: 'timestamp', 'iso-text': 'text' } as Record<string, string>)[resolveDateStorageType(field)] ?? 'bigint'
        : mapFieldTypeToSQLType(field, 'mysql'));
      const current = curColMap.get(column);
      const charBytes = current?.characterSet || current?.characterSetMaxBytes ? current.characterSetMaxBytes : curTable.characterSetMaxBytes;
      if (type === 'text') return (field?.type === 'string' ? field.maxLength ?? 191 : 191) * (charBytes ?? 4);
      const bytes = mysqlFixedKeyBytes(current && !changedMySqlColumns.has(column) ? current.columnType ?? current.dataType : type ?? '');
      if (bytes) return bytes;
      throw new Error(`Cannot generate MySQL column change for ${dbName}: the index key size of ${column} cannot be proven safe`);
    };
    for (const index of requiredIndexes) {
      if (!index.columns.some((column) => changedMySqlColumns.has(column))) continue;
      if (typeof budget === 'string') throw new Error(`Cannot generate MySQL column change for ${dbName}: the key size of ${index.name} cannot be proven to fit, because ${budget}.`);
      const parts = index.columns.map((column) => ({ column, bytes: keyPartBytes(column) }));
      const total = parts.reduce((sum, part) => sum + part.bytes, 0);
      if (total <= budget.total && parts.every((part) => part.bytes <= budget.part)) continue;
      const key = `${index.name} (${parts.map((part) => `${part.column} ${part.bytes} bytes`).join(', ')})`;
      throw new Error(total > budget.total
          ? `Cannot generate MySQL column change for ${dbName}: the migrated key ${key} would take ${total} bytes, over the ${budget.total}-byte InnoDB key limit for innodb_page_size ${budget.innodbPageSize}. innodb_page_size cannot change on an existing instance; shorten the key's columns in the schema, then generate the migration again.`
          : `Cannot generate MySQL column change for ${dbName}: ${budget.partLimit} limits index key parts to 767 bytes, which the migrated key ${key} would exceed. ${budget.remedy}, then generate the migration again.`);
    }
    const rebuiltIndexes: NonNullable<TableDiff['rebuiltIndexes']> =
      changedMySqlColumns.size === 0
        ? []
        : requiredIndexes.flatMap((requiredIndex) => {
            if (changedIndexNames.has(requiredIndex.name)) return [];
            const currentIndex = curTable.indexes.find(
              (candidate) => candidate.name === requiredIndex.name,
            );
            if (
              !currentIndex ||
              !currentIndex.columns.some((column) => changedMySqlColumns.has(column)) ||
              keepsIndexThroughWidening(currentIndex)
            ) return [];

            const currentTextColumns = currentIndex.columns.filter((column) => {
              const currentColumn = curTable.columns.find(
                (candidate) => candidate.columnName === column,
              );
              return currentColumn
                ? isUnboundedMySqlTextType(currentColumn.dataType)
                : false;
            });
            const currentColumnMetadata = currentIndex.columns.map((column) => {
              const currentColumn = curTable.columns.find(
                (candidate) => candidate.columnName === column,
              );
              return currentColumn
                ? {
                    dataType: currentColumn.dataType,
                    ...(currentColumn.columnType
                      ? { columnType: currentColumn.columnType }
                      : {}),
                    ...(currentColumn.maxLength !== undefined
                      ? { maxLength: currentColumn.maxLength }
                      : {}),
                  }
                : null;
            });

            return [{
              name: requiredIndex.name,
              current: {
                columns: [...currentIndex.columns],
                unique: currentIndex.isUnique,
                ...(currentTextColumns.length > 0
                  ? { textColumns: currentTextColumns }
                  : {}),
                ...(currentIndex.prefixLengths?.some((length) => length !== null)
                  ? { prefixLengths: [...currentIndex.prefixLengths] }
                  : {}),
                ...(currentIndex.indexType
                  ? { indexType: currentIndex.indexType }
                  : {}),
                ...(currentColumnMetadata.some((metadata) => metadata !== null)
                  ? { columnMetadata: currentColumnMetadata }
                  : {}),
              },
              required: {
                columns: [...requiredIndex.columns],
                unique: requiredIndex.unique,
              },
            }];
          });
    const constrainedRebuiltIndexes = rebuiltIndexes.filter((index) =>
      curTable.constraints.some(
        (constraint) =>
          (isLocalForeignKey(constraint) &&
            indexStartsWith(index.current.columns, constraint.columns)) ||
          (isInboundForeignKey(constraint) &&
            indexStartsWith(
              index.current.columns,
              constraint.referencedColumns ?? [],
            )),
      ),
    );
    if (constrainedRebuiltIndexes.length > 0) {
      throw new Error(
        `Cannot generate MySQL column change for ${dbName}: foreign-key supporting indexes must be migrated explicitly: ${constrainedRebuiltIndexes
          .map((index) => index.name)
          .join(', ')}`,
      );
    }

    if (
      missingColumns.length > 0 ||
      extraColumns.length > 0 ||
      columnChanges.length > 0 ||
      missingIndexes.length > 0 ||
      changedIndexes.length > 0 ||
      rebuiltIndexes.length > 0
    ) {
      diffs.push({
        tableName: dbName,
        action: 'alter',
        missingColumns,
        extraColumns,
        columnChanges,
        missingIndexes,
        changedIndexes,
        rebuiltIndexes,
      });
    }
  }

  if (options.physicalTables) {
    for (const diff of diffs) diff.requiredTable = requiredMap.get(diff.tableName);
  }
  return diffs;
}

/**
 * Create migration plan from schema diff
 */
export function createMigrationPlan(
  namespace: string,
  fromVersion: number,
  toVersion: number,
  tableDiffs: TableDiff[]
): MigrationPlan {
  return {
    namespace,
    fromVersion,
    toVersion,
    changes: tableDiffs,
  };
}

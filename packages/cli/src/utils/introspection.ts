/**
 * Schema introspection utilities for different database types
 * Queries information_schema or equivalent to discover current database structure
 */

import type { TableSchema, FieldSchema } from '@superfunctions/db';

export interface DatabaseColumn {
  dialect?: 'postgres' | 'mysql' | 'sqlite';
  tableName: string;
  columnName: string;
  dataType: string;
  /** Complete dialect-native type, for example `decimal(10,2) unsigned`. */
  columnType?: string;
  maxLength?: number | null;
  extra?: string | null;
  generationExpression?: string | null;
  domainName?: string | null;
  isGenerated?: boolean;
  isVisible?: boolean;
  characterSet?: string | null;
  /** MySQL bytes per character of `characterSet` (CHARACTER_SETS.MAXLEN). */
  characterSetMaxBytes?: number | null;
  collation?: string | null;
  comment?: string | null;
  isNullable: boolean;
  defaultValue: string | null;
  isPrimaryKey: boolean;
  isUnique: boolean;
}

export interface DatabaseTable {
  name: string;
  hasMarkerConstraint?: boolean;
  schema?: string;
  /** MySQL key-budget facts: ENGINE, ROW_FORMAT, @@innodb_page_size and VERSION(). */
  engine?: string | null;
  rowFormat?: string | null;
  innodbPageSize?: number | null;
  serverVersion?: string | null;
  /** MySQL bytes per character of the table's default character set. */
  characterSetMaxBytes?: number | null;
  columns: DatabaseColumn[];
  indexes: DatabaseIndex[];
  constraints: DatabaseConstraint[];
}

export interface DatabaseIndex {
  name: string;
  tableName: string;
  columns: string[];
  /** MySQL prefix length for each corresponding column, or null for full width. */
  prefixLengths?: Array<number | null>;
  /** Dialect-native MySQL index method, for example BTREE or FULLTEXT. */
  indexType?: string;
  isUnique: boolean;
}

export interface DatabaseConstraint {
  name: string;
  type: 'PRIMARY KEY' | 'FOREIGN KEY' | 'UNIQUE' | 'CHECK';
  tableName: string;
  tableSchema?: string;
  columns: string[];
  referencedTable?: string;
  referencedTableSchema?: string;
  referencedColumns?: string[];
}

/**
 * Introspect PostgreSQL database schema
 */
export async function introspectPostgres(
  db: any,
  schema: string = 'public',
  tablePrefix?: string
): Promise<DatabaseTable[]> {
  // Query tables
  const tablesQuery = `
    SELECT table_name 
    FROM information_schema.tables 
    WHERE table_schema = $1 
      AND table_type = 'BASE TABLE'
      ${tablePrefix ? `AND table_name LIKE $2` : ''}
    ORDER BY table_name
  `;
  const tables = await db.query(
    tablesQuery,
    tablePrefix ? [schema, `${tablePrefix}%`] : [schema]
  );

  const result: DatabaseTable[] = [];

  for (const { table_name } of tables.rows) {
    // Query columns
    const columnsQuery = `
      SELECT 
        c.column_name,
        c.data_type,
        c.character_maximum_length,
        c.is_nullable,
        c.column_default,
        c.generation_expression,
        c.domain_name,
        CASE WHEN pk.column_name IS NOT NULL THEN true ELSE false END as is_primary_key,
        CASE WHEN uq.column_name IS NOT NULL THEN true ELSE false END as is_unique
      FROM information_schema.columns c
      LEFT JOIN (
        SELECT ku.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage ku 
          ON tc.constraint_name = ku.constraint_name
        WHERE tc.table_schema = $1 
          AND tc.table_name = $2
          AND tc.constraint_type = 'PRIMARY KEY'
      ) pk ON c.column_name = pk.column_name
      LEFT JOIN (
        SELECT ku.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage ku 
          ON tc.constraint_name = ku.constraint_name
        WHERE tc.table_schema = $1 
          AND tc.table_name = $2
          AND tc.constraint_type = 'UNIQUE'
      ) uq ON c.column_name = uq.column_name
      WHERE c.table_schema = $1 
        AND c.table_name = $2
      ORDER BY c.ordinal_position
    `;
    const columns = await db.query(columnsQuery, [schema, table_name]);

    // Query indexes
    const indexesQuery = `
      SELECT 
        i.indexname as name,
        i.tablename,
        ARRAY_AGG(a.attname ORDER BY array_position(ix.indkey, a.attnum)) as columns,
        ix.indisunique as is_unique
      FROM pg_indexes i
      JOIN pg_class c ON c.relname = i.indexname
      JOIN pg_namespace index_ns ON index_ns.oid = c.relnamespace
      JOIN pg_index ix ON ix.indexrelid = c.oid
      JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ANY(ix.indkey)
      WHERE i.schemaname = $1 
        AND index_ns.nspname = $1
        AND i.tablename = $2
      GROUP BY i.indexname, i.tablename, ix.indisunique
    `;
    const indexes = await db.query(indexesQuery, [schema, table_name]);

    result.push({
      name: table_name,
      columns: columns.rows.map((c: any) => ({
        dialect: 'postgres' as const,
        tableName: table_name,
        columnName: c.column_name,
        dataType: c.data_type,
        maxLength: c.character_maximum_length == null
          ? null
          : Number(c.character_maximum_length),
        isNullable: c.is_nullable === 'YES',
        defaultValue: c.column_default,
        generationExpression: c.generation_expression,
        domainName: c.domain_name,
        isPrimaryKey: c.is_primary_key,
        isUnique: c.is_unique,
      })),
      indexes: indexes.rows.map((idx: any) => ({
        name: idx.name,
        tableName: idx.tablename,
        columns: idx.columns,
        isUnique: idx.is_unique,
      })),
      constraints: [],
    });
  }

  return result;
}

type MySqlQuery = (sql: string, params: unknown[]) => Promise<[any[], unknown?]>;

/**
 * Adapt the CLI's MySQL connections to one `[rows]` query shape: Drizzle's
 * mysql2/promise pool already returns it, Kysely's callback mysql2 pool
 * exposes it through `promise()`, and Prisma runs raw SQL with `?` parameters.
 */
function mysqlQuery(db: any): MySqlQuery {
  if (typeof db?.$queryRawUnsafe === 'function') {
    return async (sql, params) => [await db.$queryRawUnsafe(sql, ...params)];
  }
  if (typeof db?.promise === 'function') {
    const promisePool = db.promise();
    return (sql, params) => promisePool.query(sql, params);
  }
  return (sql, params) => db.query(sql, params);
}

function hasColumnCheck(sql: string, columnName: string): boolean {
  // Match balanced CHECK expressions without interpreting literals or comments as identifiers.
  const tokens = (sql.match(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\p{L}\p{N}_$]+|[()]/gu) ?? [])
    .filter((token) => !token.startsWith('--') && !token.startsWith('/*'));
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (depth > 0) {
      if (token === '(') depth++;
      else if (token === ')') depth--;
      else if (token.replace(/^["`\[]|["`\]]$/g, '').toLowerCase() === columnName) return true;
    } else if (token === '(' && tokens[index - 1]?.toLowerCase() === 'check') {
      depth = 1;
    }
  }
  return false;
}

export async function mysqlColumnHasCheck(db: any, table: string, column: string): Promise<boolean> {
  const query = mysqlQuery(db);
  const forTable = `tc.TABLE_SCHEMA = DATABASE() AND BINARY tc.TABLE_NAME = BINARY ? AND tc.CONSTRAINT_TYPE = 'CHECK'`;
  // Older MySQL servers do not expose CHECK_CONSTRAINTS.
  const [checks] = await query(`SELECT 1 FROM information_schema.TABLE_CONSTRAINTS tc WHERE ${forTable} LIMIT 1`, [table]);
  if (checks.length === 0) return false;
  const [rows] = await query(`SELECT cc.CHECK_CLAUSE AS clause FROM information_schema.TABLE_CONSTRAINTS tc
    LEFT JOIN information_schema.CHECK_CONSTRAINTS cc
      ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
    WHERE ${forTable}`, [table]);
  return rows.length === 0 || rows.some(({ clause }) => typeof clause !== 'string' ||
    clause.toLowerCase().match(/[\p{L}\p{N}_$]+/gu)?.includes(column));
}

/** The connection's default database (`SELECT DATABASE()`), which introspection reads. */
export async function mysqlConnectionDatabase(connection: any): Promise<string> {
  const [rows] = await mysqlQuery(connection)('SELECT DATABASE() AS database_name', []);
  if (rows?.[0]?.database_name) return rows[0].database_name;
  throw new Error('The MySQL connection has no default database; add one to its connection URL.');
}

/**
 * Introspect MySQL database schema
 */
export async function introspectMySQL(
  connection: any,
  database: string,
  tablePrefix?: string
): Promise<DatabaseTable[]> {
  const db = { query: mysqlQuery(connection) };
  const toNumber = (value: unknown) => (value == null ? null : Number(value)); // Prisma: bigint
  const [[pageSizeRow] = []] = await db.query('SELECT @@innodb_page_size AS page_size, VERSION() AS server_version', []);
  // Query tables
  const tablesQuery = `
    SELECT TABLE_NAME as table_name, ENGINE as engine, ROW_FORMAT as row_format,
      (SELECT cs.MAXLEN FROM information_schema.COLLATIONS co
        JOIN information_schema.CHARACTER_SETS cs ON cs.CHARACTER_SET_NAME = co.CHARACTER_SET_NAME
        WHERE co.COLLATION_NAME = t.TABLE_COLLATION) as character_set_max_bytes
    FROM information_schema.TABLES t
    WHERE TABLE_SCHEMA = ?
      AND TABLE_TYPE = 'BASE TABLE'
      ${tablePrefix ? `AND TABLE_NAME LIKE ?` : ''}
    ORDER BY TABLE_NAME
  `;
  const [tables] = await db.query(
    tablesQuery,
    tablePrefix ? [database, `${tablePrefix}%`] : [database]
  );

  const result: DatabaseTable[] = [];

  for (const { table_name, engine, row_format, character_set_max_bytes } of tables) {
    // Query columns
    const columnsQuery = `
      SELECT 
        COLUMN_NAME as column_name,
        DATA_TYPE as data_type,
        COLUMN_TYPE as column_type,
        CHARACTER_MAXIMUM_LENGTH as character_maximum_length,
        EXTRA as extra,
        GENERATION_EXPRESSION as generation_expression,
        CHARACTER_SET_NAME as character_set_name,
        (SELECT cs.MAXLEN FROM information_schema.CHARACTER_SETS cs
          WHERE cs.CHARACTER_SET_NAME = c.CHARACTER_SET_NAME) as character_set_max_bytes,
        COLLATION_NAME as collation_name,
        COLUMN_COMMENT as column_comment,
        IS_NULLABLE as is_nullable,
        COLUMN_DEFAULT as column_default,
        COLUMN_KEY as column_key
      FROM information_schema.COLUMNS c
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION
    `;
    const [columns] = await db.query(columnsQuery, [database, table_name]);

    // Query indexes
    const indexesQuery = `
      SELECT 
        INDEX_NAME as name,
        TABLE_NAME as table_name,
        NON_UNIQUE as non_unique,
        COLUMN_NAME as column_name,
        SUB_PART as sub_part,
        INDEX_TYPE as index_type
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
      ORDER BY INDEX_NAME, SEQ_IN_INDEX
    `;
    const [indexRows] = await db.query(indexesQuery, [database, table_name]);

    // Query both foreign keys declared by this table and inbound foreign keys
    // that reference it. MySQL can reject a column type/width change while
    // either dependency remains active, so migration planning must be able to
    // refuse changes it cannot safely sequence.
    const constraintsQuery = `
      SELECT
        CONSTRAINT_NAME as name,
        TABLE_SCHEMA as table_schema,
        TABLE_NAME as table_name,
        COLUMN_NAME as column_name,
        REFERENCED_TABLE_SCHEMA as referenced_table_schema,
        REFERENCED_TABLE_NAME as referenced_table,
        REFERENCED_COLUMN_NAME as referenced_column
      FROM information_schema.KEY_COLUMN_USAGE
      WHERE REFERENCED_TABLE_NAME IS NOT NULL
        AND (
          (TABLE_SCHEMA = ? AND TABLE_NAME = ?)
          OR
          (REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?)
        )
      ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION
    `;
    const [constraintRows] = await db.query(
      constraintsQuery,
      [database, table_name, database, table_name],
    );

    // Group indexes by name
    const indexMap = new Map<string, DatabaseIndex>();
    for (const row of indexRows as any[]) {
      if (!indexMap.has(row.name)) {
        indexMap.set(row.name, {
          name: row.name,
          tableName: row.table_name,
          columns: [],
          prefixLengths: [],
          indexType: row.index_type,
          isUnique: Number(row.non_unique) === 0,
        });
      }
      indexMap.get(row.name)!.columns.push(row.column_name);
      indexMap.get(row.name)!.prefixLengths!.push(
        row.sub_part == null ? null : Number(row.sub_part),
      );
    }

    const constraintMap = new Map<string, DatabaseConstraint>();
    for (const row of constraintRows as any[]) {
      const key = `${row.table_schema}:${row.table_name}:${row.name}`;
      if (!constraintMap.has(key)) {
        constraintMap.set(key, {
          name: row.name,
          type: 'FOREIGN KEY',
          tableSchema: row.table_schema,
          tableName: row.table_name,
          columns: [],
          referencedTableSchema: row.referenced_table_schema,
          referencedTable: row.referenced_table,
          referencedColumns: [],
        });
      }
      const constraint = constraintMap.get(key)!;
      constraint.columns.push(row.column_name);
      constraint.referencedColumns!.push(row.referenced_column);
    }

    result.push({
      name: table_name,
      schema: database,
      engine: engine ?? null,
      rowFormat: row_format ?? null,
      innodbPageSize: toNumber(pageSizeRow?.page_size),
      serverVersion: pageSizeRow?.server_version ?? null,
      characterSetMaxBytes: toNumber(character_set_max_bytes),
      columns: (columns as any[]).map((c) => ({
        dialect: 'mysql' as const,
        tableName: table_name,
        columnName: c.column_name,
        dataType: c.data_type,
        columnType: c.column_type,
        maxLength: c.character_maximum_length == null
          ? null
          : Number(c.character_maximum_length),
        extra: c.extra,
        generationExpression: c.generation_expression,
        isVisible: !/\bINVISIBLE\b/i.test(String(c.extra ?? '')),
        characterSet: c.character_set_name,
        characterSetMaxBytes: toNumber(c.character_set_max_bytes),
        collation: c.collation_name,
        comment: c.column_comment,
        isNullable: c.is_nullable === 'YES',
        defaultValue: c.column_default,
        isPrimaryKey: c.column_key === 'PRI',
        isUnique: c.column_key === 'UNI',
      })),
      indexes: Array.from(indexMap.values()),
      constraints: Array.from(constraintMap.values()),
    });
  }

  return result;
}

/**
 * Introspect SQLite database schema
 */
export async function introspectSQLite(
  db: any,
  tablePrefix?: string,
  includeHiddenColumn?: string,
): Promise<DatabaseTable[]> {
  // Query tables
  const tablesQuery = `
    SELECT name as table_name, sql
    FROM sqlite_master 
    WHERE type = 'table' 
      AND name NOT LIKE 'sqlite_%'
      ${tablePrefix ? `AND name LIKE ?` : ''}
    ORDER BY name
  `;
  const tables = await db.all(
    tablesQuery,
    tablePrefix ? [`${tablePrefix}%`] : []
  );

  const result: DatabaseTable[] = [];

  for (const { table_name, sql } of tables) {
    // Query columns using PRAGMA
    const columns = includeHiddenColumn
      ? await db.all('SELECT * FROM pragma_table_xinfo(?) WHERE hidden = 0 OR lower(name) = ?',
        [table_name, includeHiddenColumn])
      : await db.all(`PRAGMA table_info(${table_name})`);

    // Query indexes
    const indexesQuery = await db.all(
      `SELECT name, "unique" AS is_unique FROM pragma_index_list(?)`,
      [table_name]
    );

    const indexes: DatabaseIndex[] = [];
    for (const { name, is_unique } of indexesQuery) {
      const indexInfo = await db.all(
        `SELECT name, seqno FROM pragma_index_info(?) ORDER BY seqno`,
        [name],
      );
      indexes.push({
        name,
        tableName: table_name,
        columns: indexInfo.map((i: any) => i.name),
        isUnique: Number(is_unique) === 1,
      });
    }

    result.push({
      name: table_name,
      hasMarkerConstraint: includeHiddenColumn && columns.some((c: any) => c.name.toLowerCase() === includeHiddenColumn)
        ? typeof sql !== 'string' || hasColumnCheck(sql, includeHiddenColumn) ||
          (await db.all('SELECT 1 FROM pragma_foreign_key_list(?) WHERE lower("from") = ?',
            [table_name, includeHiddenColumn])).length > 0
        : undefined,
      columns: columns.map((c: any) => ({
        dialect: 'sqlite' as const,
        tableName: table_name,
        columnName: c.name,
        dataType: c.type,
        isNullable: c.notnull === 0,
        ...(c.hidden > 1 ? { isGenerated: true } : {}),
        defaultValue: c.dflt_value,
        isPrimaryKey: c.pk === 1,
        isUnique: false,
      })),
      indexes,
      constraints: [],
    });
  }

  return result;
}

/**
 * Convert database column type to FieldSchema type
 */
export function mapDatabaseTypeToFieldType(dbType: string): FieldSchema['type'] {
  const normalized = dbType.toLowerCase();

  if (normalized.includes('int') || normalized.includes('serial')) {
    return normalized.includes('big') ? 'bigint' : 'number';
  }
  if (
    normalized.includes('varchar') ||
    normalized.includes('text') ||
    normalized.includes('char')
  ) {
    return 'string';
  }
  if (normalized.includes('bool')) {
    return 'boolean';
  }
  if (
    normalized.includes('timestamp') ||
    normalized.includes('date') ||
    normalized.includes('time')
  ) {
    return 'date';
  }
  if (normalized.includes('json')) {
    return 'json';
  }
  if (normalized.includes('blob')) {
    return 'bigint';
  }

  // Default to string for unknown types
  return 'string';
}

/**
 * Convert DatabaseTable to TableSchema
 */
export function databaseTableToSchema(dbTable: DatabaseTable): TableSchema {
  const fields: Record<string, FieldSchema> = {};

  for (const col of dbTable.columns) {
    fields[col.columnName] = {
      type: mapDatabaseTypeToFieldType(col.dataType),
      required: !col.isNullable,
      unique: col.isUnique || col.isPrimaryKey,
      fieldName: col.columnName,
    };
  }

  return {
    modelName: dbTable.name,
    fields,
    indexes: dbTable.indexes.map((idx) => ({
      name: idx.name,
      fields: idx.columns,
      unique: idx.isUnique,
    })),
    constraints: [],
  };
}

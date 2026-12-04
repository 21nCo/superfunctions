/**
 * Schema introspection utilities for different database types
 * Queries information_schema or equivalent to discover current database structure
 */

import type { TableSchema, FieldSchema } from '@superfunctions/db';
import {
  columnReferences,
  foldSqlIdentifier,
  mysqlCatalogExpressionColumns,
  OAUTH_MARKER_COLUMN,
  sqlTokens,
  tokenIs,
  type MarkerDependency,
  type MarkerMetadata,
  type SqlToken,
} from './authfn-marker-schema.js';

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
  schema?: string;
  /** MySQL key-budget facts: ENGINE, ROW_FORMAT, @@innodb_page_size and VERSION(). */
  engine?: string | null;
  rowFormat?: string | null;
  innodbPageSize?: number | null;
  serverVersion?: string | null;
  /** MySQL bytes per character of the table's default character set. */
  characterSetMaxBytes?: number | null;
  characterSet?: string | null;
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
        c.domain_name,
        c.is_generated,
        CASE WHEN pk.column_name IS NOT NULL THEN true ELSE false END as is_primary_key,
        CASE WHEN uq.column_name IS NOT NULL THEN true ELSE false END as is_unique
      FROM information_schema.columns c
      LEFT JOIN (
        SELECT ku.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage ku
          USING (constraint_catalog, constraint_schema, constraint_name, table_catalog, table_schema, table_name)
        WHERE tc.table_schema = $1 
          AND tc.table_name = $2
          AND tc.constraint_type = 'PRIMARY KEY'
      ) pk ON c.column_name = pk.column_name
      LEFT JOIN (
        SELECT ku.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage ku
          USING (constraint_catalog, constraint_schema, constraint_name, table_catalog, table_schema, table_name)
        WHERE tc.table_schema = $1 
          AND tc.table_name = $2
          AND tc.constraint_type = 'UNIQUE'
      ) uq ON c.column_name = uq.column_name
      WHERE c.table_schema = $1 
        AND c.table_name = $2
      ORDER BY c.ordinal_position
    `;
    const columns = await db.query(columnsQuery, [schema, table_name]);

    // node-postgres parses text[] as an array, but returns name[] as a string.
    const indexesQuery = `
      SELECT 
        i.indexname as name,
        i.tablename,
        ARRAY_AGG(a.attname::text ORDER BY array_position(ix.indkey, a.attnum)) as columns,
        ix.indisunique as is_unique
      FROM pg_indexes i
      JOIN pg_class c ON c.relname = i.indexname
      JOIN pg_namespace index_ns ON index_ns.oid = c.relnamespace
      JOIN pg_index ix ON ix.indexrelid = c.oid
      JOIN pg_attribute a ON a.attrelid = ix.indrelid
        AND a.attnum = ANY((ix.indkey::smallint[])[0:ix.indnkeyatts - 1])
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
        domainName: c.domain_name,
        isGenerated: c.is_generated === 'ALWAYS',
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

type ResolvedMarker = { table?: DatabaseTable; metadata: MarkerMetadata };

export function withResolvedMarkerTable(tables: DatabaseTable[], name: string, resolved: ResolvedMarker): DatabaseTable[] {
  const { table, metadata } = resolved;
  const others = tables.filter((candidate) => candidate.name !== name && candidate.name !== table?.name);
  if (!table) return others;
  const column = metadata.column;
  const columns = table.columns.filter((candidate) => candidate.columnName !== column?.columnName);
  if (column) columns.push({ ...column, columnName: OAUTH_MARKER_COLUMN });
  return [...others, { ...table, name, columns }];
}

/** Read dependencies for the relation the generated, unqualified DDL will address. */
export async function introspectPostgresMarker(
  db: any, name: string, tables: DatabaseTable[],
): Promise<ResolvedMarker> {
  const { rows: [relation] } = await db.query(`
    SELECT c.oid, n.nspname AS schema, c.relkind, c.relpersistence, c.relispartition, EXISTS (
      SELECT FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = c.oid AND a.attname = $2 AND NOT a.attisdropped
    ) AS has_marker, EXISTS (
      SELECT FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid
    ) AS has_children
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = pg_catalog.to_regclass($1)
  `, [name, OAUTH_MARKER_COLUMN]);
  if (relation?.has_children) {
    throw new Error(`Cannot verify AuthFn marker on table '${relation.schema}.${name}' with inheritance children.`);
  }
  const { rows: [settings] } = await db.query(`
    SELECT pg_catalog.pg_encoding_to_char(encoding) AS encoding
    FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()
  `);
  const metadata: MarkerMetadata = { dependencies: [], databaseEncoding: settings?.encoding };
  if (!relation) return { metadata };
  if (relation.relpersistence === 't') {
    throw new Error(`Cannot verify AuthFn marker on temporary table '${relation.schema}.${name}'.`);
  }
  if (relation.relpersistence !== 'p' && relation.relpersistence !== 'u') {
    throw new Error(`Cannot verify AuthFn marker on relation '${relation.schema}.${name}' with unknown persistence.`);
  }
  if (relation.relkind !== 'r' || relation.relispartition) {
    throw new Error(`Cannot verify AuthFn marker on non-ordinary relation '${relation.schema}.${name}'.`);
  }
  const candidates = relation.schema === 'public' ? tables : await introspectPostgres(db, relation.schema, name);
  const table = candidates.find((candidate) => candidate.name === name);
  if (!table || table.columns.length === 0) {
    throw new Error(`Cannot inspect resolved AuthFn OAuth token table '${relation.schema}.${name}'.`);
  }
  metadata.column = table.columns.find((column) => column.columnName === OAUTH_MARKER_COLUMN);
  if (relation.has_marker !== Boolean(metadata.column)) {
    throw new Error(`Cannot read the AuthFn marker definition on resolved table '${relation.schema}.${name}'.`);
  }
  const { rows } = await db.query(`
    -- pg_depend can omit whole-row Vars. Keep them unresolved wherever a
    -- stored expression or rule action can implicitly read the marker.
    WITH write_objects(kind, name, classid, oid, unresolved) AS (
      SELECT 'policy', polname, 'pg_catalog.pg_policy'::regclass, oid,
        concat(polqual::text, ' ', polwithcheck::text) ~ ':varattno 0 '
      FROM pg_catalog.pg_policy WHERE polrelid = $1
      UNION ALL
      SELECT 'rule', rulename, 'pg_catalog.pg_rewrite'::regclass, oid,
        (is_instead AND ev_type IN ('2', '3')) OR -- UPDATE or INSERT replacement
        concat(ev_qual::text, ' ', ev_action::text) ~ ':varattno 0 '
      FROM pg_catalog.pg_rewrite WHERE ev_class = $1 AND ev_enabled <> 'D'
    ), objects(kind, name, attnums, generates) AS (
      SELECT 'index', c.relname::text, CASE
        WHEN concat(i.indexprs::text, ' ', i.indpred::text) ~ ':varattno 0 ' THEN NULL
        ELSE ARRAY(
        SELECT key FROM unnest(i.indkey::smallint[]) AS key WHERE key <> 0
        UNION
        SELECT d.refobjsubid::smallint FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = i.indexrelid
          AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = i.indrelid
          AND (d.refobjsubid <> 0 OR d.deptype = 'n')
      ) END, NULL::text
      FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
      WHERE i.indrelid = $1
      UNION ALL
      SELECT 'generated column', a.attname, CASE WHEN f.adbin::text ~ ':varattno 0 ' THEN NULL ELSE ARRAY(
        SELECT d.refobjsubid::smallint FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_attrdef'::regclass AND d.objid = f.oid
          AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = f.adrelid
          AND d.refobjsubid <> f.adnum
      ) END, a.attname
      FROM pg_catalog.pg_attrdef f JOIN pg_catalog.pg_attribute a ON a.attrelid = f.adrelid AND a.attnum = f.adnum
      WHERE f.adrelid = $1 AND a.attgenerated <> ''
      UNION ALL
      SELECT 'constraint', conname,
        CASE WHEN conbin::text ~ ':varattno 0 ' THEN NULL ELSE COALESCE(conkey, '{}'::smallint[]) END, NULL
      FROM pg_catalog.pg_constraint WHERE conrelid = $1
      UNION ALL
      SELECT 'foreign key', conname, confkey, NULL FROM pg_catalog.pg_constraint WHERE confrelid = $1
      UNION ALL
      SELECT kind, name, CASE WHEN unresolved THEN NULL ELSE ARRAY(
        SELECT d.refobjsubid::smallint FROM pg_catalog.pg_depend d
        WHERE d.classid = w.classid AND d.objid = w.oid AND d.refobjsubid <> 0
          AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = $1
      ) END, NULL
      FROM write_objects w
      UNION ALL
      SELECT 'trigger', tgname, NULL, NULL FROM pg_catalog.pg_trigger
      WHERE tgrelid = $1 AND NOT tgisinternal AND tgenabled <> 'D'
    )
    SELECT kind, name, generates, CASE WHEN attnums IS NULL OR 0 = ANY(attnums)
      THEN NULL ELSE ARRAY(
        SELECT a.attname::text FROM pg_catalog.pg_attribute a WHERE a.attrelid = $1 AND a.attnum = ANY(attnums)
      ) END AS columns
    FROM objects
  `, [relation.oid]);
  // Catalog column dependencies omit whole-row Vars and opaque trigger bodies.
  metadata.dependencies = rows;
  return { table, metadata };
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

function mysqlQuotedIdentifier(name: string): string {
  return '`' + name.replaceAll('`', '``') + '`';
}

async function mysqlCanSeeAllTriggers(query: MySqlQuery, table: DatabaseTable): Promise<boolean> {
  if (!table.schema) return false;
  const schema = mysqlQuotedIdentifier(table.schema);
  const scopes = ['*.*', `${schema}.*`, `${schema}.${mysqlQuotedIdentifier(table.name)}`];
  const [rows] = await query('SHOW GRANTS FOR CURRENT_USER', []);
  const grants = rows.flatMap((row) => {
    const [statement] = Object.values(row);
    if (typeof statement !== 'string') return [];
    return scopes.flatMap((scope) => {
      const location = statement.indexOf(` ON ${scope} `);
      if (location < 0) return [];
      const privilege = /^(GRANT|REVOKE) (.*)$/.exec(statement.slice(0, location));
      return privilege && privilege[2].split(/,\s*/).some((value) => /^(TRIGGER|ALL PRIVILEGES|ALL)$/.test(value))
        ? [privilege[1]] : [];
    });
  });
  return grants.includes('GRANT') && !grants.includes('REVOKE');
}

export async function introspectMySQLMarker(
  db: any, name: string, tables: DatabaseTable[],
): Promise<ResolvedMarker> {
  const query = mysqlQuery(db);
  const [[settings]] = await query(`
    SELECT @@lower_case_table_names AS case_mode, @@sql_mode AS sql_mode,
      (SELECT DEFAULT_CHARACTER_SET_NAME FROM information_schema.SCHEMATA
        WHERE SCHEMA_NAME = DATABASE()) AS database_charset
  `, []);
  const caseMode = Number(settings?.case_mode ?? NaN);
  if (![0, 1, 2].includes(caseMode) || typeof settings.sql_mode !== 'string') {
    throw new Error('Cannot resolve the AuthFn OAuth token table with unknown MySQL identifier or SQL mode.');
  }
  const matches = (actual: string) => (caseMode === 0 ? actual : foldSqlIdentifier(actual)) === name;
  const [relations] = await query(`
    SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
      AND IF(@@lower_case_table_names = 0, BINARY TABLE_NAME, BINARY LOWER(TABLE_NAME)) = BINARY ?
  `, [name]);
  const metadata: MarkerMetadata = { dependencies: [], inheritedCharset: settings.database_charset };
  try {
    const [[definition]] = await query(`SHOW CREATE TABLE ${mysqlQuotedIdentifier(name)}`, []);
    if (typeof definition?.['Create Table'] !== 'string' || !/^CREATE TABLE\s/i.test(definition['Create Table'])) {
      throw new Error(`Cannot verify the resolved AuthFn OAuth token table '${name}' as a persistent base table.`);
    }
  } catch (error) {
    const failure = error as { code?: string; errno?: number; meta?: { code?: string } };
    if (relations.length === 0 && !tables.some((table) => matches(table.name)) &&
        (failure?.errno === 1146 || failure?.code === 'ER_NO_SUCH_TABLE' || failure?.meta?.code === '1146')) {
      return { metadata };
    }
    throw error;
  }
  const [relation] = relations;
  const table = tables.find((candidate) => candidate.name === relation?.name);
  if (relations.length !== 1 || relation.type !== 'BASE TABLE' || !table?.columns.length) {
    throw new Error(`Cannot inspect resolved AuthFn OAuth token table '${name}'.`);
  }
  metadata.inheritedCharset = table.characterSet;
  metadata.column = table.columns.find((column) => foldSqlIdentifier(column.columnName) === OAUTH_MARKER_COLUMN);
  const dependency = (kind: string, name: string, sql: unknown) => ({
    kind, name, columns: mysqlCatalogExpressionColumns(sql, settings.sql_mode),
  });
  for (const column of table.columns) {
    if (!column.generationExpression && !/\b(?:VIRTUAL|STORED) GENERATED\b/i.test(column.extra ?? '')) continue;
    column.isGenerated = true;
    metadata.dependencies.push({
      ...dependency('generated column', column.columnName, column.generationExpression),
      generates: column.columnName,
    });
  }
  const params = [table.name];
  const tableMatch = 'TABLE_SCHEMA = DATABASE() AND BINARY TABLE_NAME = BINARY ?';
  const hasFunctionalIndex = table.indexes.some((index) => index.columns.some((column) => column == null));
  const [expressions] = hasFunctionalIndex ? await query(`
    SELECT INDEX_NAME AS name, EXPRESSION AS expression FROM information_schema.STATISTICS
    WHERE ${tableMatch} AND COLUMN_NAME IS NULL
  `, params) : [[]];
  for (const index of table.indexes) {
    const missingParts = index.columns.filter((column) => column == null).length;
    const parts = expressions.filter((row) => row.name === index.name)
      .map((row) => mysqlCatalogExpressionColumns(row.expression, settings.sql_mode));
    metadata.dependencies.push({
      kind: 'index', name: index.name,
      columns: parts.length !== missingParts || parts.some((part) => part === null)
        ? null : [...index.columns.filter((column) => column != null), ...parts.flatMap((part) => part ?? [])],
    });
  }
  for (const key of table.constraints) {
    const columns = [
      ...(key.tableName === table.name && key.tableSchema === table.schema ? key.columns : []),
      ...(key.referencedTable === table.name && key.referencedTableSchema === table.schema ? key.referencedColumns ?? [] : []),
    ];
    metadata.dependencies.push({ kind: key.type, name: key.name, columns });
  }
  const [checks] = await query(`
    SELECT CONSTRAINT_NAME AS name FROM information_schema.TABLE_CONSTRAINTS
    WHERE ${tableMatch} AND CONSTRAINT_TYPE = 'CHECK'
  `, params);
  if (checks.length) {
    // Probe TABLE_CONSTRAINTS first for servers without a CHECK_CONSTRAINTS catalog.
    const [clauses] = await query(`
      SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
      FROM information_schema.TABLE_CONSTRAINTS tc
      JOIN information_schema.CHECK_CONSTRAINTS cc
        ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
      WHERE tc.TABLE_SCHEMA = DATABASE() AND BINARY tc.TABLE_NAME = BINARY ? AND tc.CONSTRAINT_TYPE = 'CHECK'
    `, params);
    for (const { name: check } of checks) {
      const matchingClauses = clauses.filter(({ name }) => name === check);
      metadata.dependencies.push(dependency('CHECK', check, matchingClauses.length === 1 ? matchingClauses[0].clause : null));
    }
  }
  const [triggers] = await query(`
    SELECT TRIGGER_NAME AS name, ACTION_STATEMENT AS statement, SQL_MODE AS sql_mode
    FROM information_schema.TRIGGERS
    WHERE EVENT_OBJECT_SCHEMA = DATABASE() AND BINARY EVENT_OBJECT_TABLE = BINARY ?
  `, params);
  // MySQL hides trigger rows from accounts without TRIGGER on the table.
  if (triggers.length === 0 && !await mysqlCanSeeAllTriggers(query, table)) {
    metadata.dependencies.push({ kind: 'trigger catalog', name: 'TRIGGER privilege could not be verified', columns: null });
  }
  for (const trigger of triggers) {
    metadata.dependencies.push({
      kind: 'trigger', name: trigger.name,
      columns: typeof trigger.sql_mode === 'string'
        ? triggerColumns(sqlTokens(trigger.statement, 'mysql', trigger.sql_mode), table.name) : null,
    });
  }
  return { table, metadata };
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
      (SELECT co.CHARACTER_SET_NAME FROM information_schema.COLLATIONS co
        WHERE co.COLLATION_NAME = t.TABLE_COLLATION) as character_set_name,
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

  for (const { table_name, engine, row_format, character_set_name, character_set_max_bytes } of tables) {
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
      characterSet: character_set_name ?? null,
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
  schema = 'main',
  exactTable?: string,
): Promise<DatabaseTable[]> {
  // Query tables
  const tablesQuery = `
    SELECT name as table_name
    FROM ${sqliteCatalog(schema)}
    WHERE type = 'table' 
      AND name NOT GLOB 'sqlite_*'
      ${tablePrefix ? `AND name LIKE ?` : ''}
      ${exactTable ? `AND name = ? COLLATE NOCASE` : ''}
    ORDER BY name
  `;
  const tables = await db.all(
    tablesQuery,
    [...(tablePrefix ? [`${tablePrefix}%`] : []), ...(exactTable ? [exactTable] : [])],
  );

  const result: DatabaseTable[] = [];

  for (const { table_name } of tables) {
    // Query columns using PRAGMA
    const columns = await db.all('SELECT * FROM pragma_table_info(?, ?)', [table_name, schema]);

    // Query indexes
    const indexesQuery = await db.all(
      `SELECT name, "unique" AS is_unique FROM pragma_index_list(?, ?)`,
      [table_name, schema],
    );

    const indexes: DatabaseIndex[] = [];
    for (const { name, is_unique } of indexesQuery) {
      const indexInfo = await db.all(
        `SELECT name, seqno FROM pragma_index_info(?, ?) ORDER BY seqno`,
        [name, schema],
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
      columns: columns.map((c: any) => ({
        dialect: 'sqlite' as const,
        tableName: table_name,
        columnName: c.name,
        dataType: c.type,
        isNullable: Number(c.notnull) === 0,
        defaultValue: c.dflt_value,
        isPrimaryKey: Number(c.pk) === 1,
        isUnique: false,
      })),
      indexes,
      constraints: [],
    });
  }

  return result;
}

function sqliteCatalog(schema: string): string {
  return '"' + schema.replaceAll('"', '""') + '".sqlite_schema';
}

interface SQLiteTriggerColumns {
  tableColumns: ReadonlySet<string>;
  conflictColumns: ReadonlySet<string> | null;
}

function sqliteUpdateTargets(tokens: SqlToken[], set: number): string[] | null {
  if (!tokenIs(tokens[set], 'set')) return null;
  const targets: string[] = [];
  let position = set + 1;
  while (position < tokens.length) {
    const tuple = parenContents(tokens, position);
    const names = tuple ?? tokens.slice(position, position + 1);
    if (names.length % 2 !== 1 || !names.every((token, i) =>
      i % 2 ? tokenIs(token, ',') : token.kind !== 'symbol')) return null;
    for (let i = 0; i < names.length; i += 2) targets.push(foldSqlIdentifier(names[i].value));
    position += tuple ? tuple.length + 2 : 1;
    if (!tokenIs(tokens[position++], '=')) return null;

    // Skip the right-hand expression, including commas in calls and row values.
    for (; position < tokens.length; position++) {
      const token = tokens[position];
      if (tokenIs(token, ',') || tokenIs(token, ';') || tokenIs(token, 'where') ||
          (tokenIs(token, 'from') && !tokenIs(tokens[position - 1], 'distinct'))) break;
      if (tokenIs(token, '(')) {
        const expression = parenContents(tokens, position);
        if (!expression) return null;
        position += expression.length + 1;
      }
    }
    if (!tokenIs(tokens[position++], ',')) return targets;
  }
  return null;
}

function triggerWriteColumns(
  tokens: SqlToken[], table: string, sqlite?: SQLiteTriggerColumns,
): string[] | null {
  const references: string[] = [];
  for (const [index, token] of tokens.entries()) {
    const replace = tokenIs(token, 'replace');
    const update = sqlite && tokenIs(token, 'update');
    const deleteFrom = sqlite && tokenIs(token, 'delete') && tokenIs(tokens[index + 1], 'from');
    if (!replace && !update && !deleteFrom && !tokenIs(token, 'insert')) continue;
    let target = index + (deleteFrom ? 2 : 1);
    if (tokenIs(tokens[target], 'or')) target += 2;
    while (!sqlite && ['low_priority', 'delayed', 'high_priority', 'ignore']
      .some((word) => tokenIs(tokens[target], word))) target++;
    if (tokenIs(tokens[target], 'into')) target++;
    else if (sqlite && !update && !deleteFrom) continue;
    if (tokenIs(tokens[target + 1], '.')) target += 2;
    if (tokens[target]?.kind === 'symbol' || foldSqlIdentifier(tokens[target]?.value ?? '') !== table) continue;
    if (sqlite) {
      // The outer statement can impose REPLACE despite the trigger's own policy.
      // Only updates that leave all conflict keys unchanged can preserve the row.
      const { conflictColumns, tableColumns } = sqlite;
      if (!update || !conflictColumns) return null;
      const targets = sqliteUpdateTargets(tokens, target + 1);
      if (!targets || targets.some((column) =>
        !tableColumns.has(column) || conflictColumns.has(column))) return null;
      references.push(...targets);
      continue;
    }
    // MySQL disallows trigger writes to the table used by the invoking statement.
    if (replace || (tokenIs(tokens[index + 1], 'or') && tokenIs(tokens[index + 2], 'replace'))) return null;
    if (tokenIs(tokens[target + 1], 'set')) continue;
    const columns = parenContents(tokens, target + 1);
    // An INSERT ... SELECT can also open with a parenthesis.
    if (!columns?.length || columns.length % 2 === 0 || !columns.every((column, i) =>
      i % 2 ? tokenIs(column, ',') : ['word', 'identifier'].includes(column.kind))) return null;
    references.push(...columns.filter((_, i) => i % 2 === 0).map(({ value }) => foldSqlIdentifier(value)));
  }
  return references;
}

function triggerColumns(
  tokens: SqlToken[] | null, table: string, sqlite?: SQLiteTriggerColumns,
): string[] | null {
  if (!tokens?.length) return null;
  if (sqlite) {
    const event = tokens.findIndex((token) => ['insert', 'update', 'delete'].some((word) => tokenIs(token, word)));
    if (event < 0) return null;
    tokens = tokens.slice(event);
  }
  if (tokens.some((token) => ['call', '*'].some((word) => tokenIs(token, word)))) return null;
  const writeColumns = triggerWriteColumns(tokens, foldSqlIdentifier(table), sqlite);
  if (!writeColumns) return null;
  const columns = [...columnReferences(tokens), ...writeColumns];
  if (sqlite) {
    // SQLite accepts single-quoted column names, including in tuple assignments.
    for (const token of tokens) {
      if (token.kind === 'literal') columns.push(foldSqlIdentifier(token.value));
    }
  }
  return columns;
}

function parenContents(tokens: SqlToken[], open: number): SqlToken[] | null {
  if (open < 0 || !tokenIs(tokens[open], '(')) return null;
  let depth = 1;
  for (let i = open + 1; i < tokens.length; i++) {
    if (tokenIs(tokens[i], '(')) depth++;
    if (tokenIs(tokens[i], ')') && --depth === 0) return tokens.slice(open + 1, i);
  }
  return null;
}

function sqliteTableDependencies(tokens: SqlToken[] | null, columns: any[]): MarkerDependency[] {
  const definitions = tokens && parenContents(tokens, tokens.findIndex((token) => tokenIs(token, '(')));
  if (!definitions) return [{ kind: 'table definition', name: 'sqlite_schema', columns: null }];
  const dependencies: MarkerDependency[] = [];
  const generated = new Set(columns.filter((column) => Number(column.hidden) > 1)
    .map((column) => foldSqlIdentifier(column.name)));
  let columnName: string | undefined;
  for (let i = 0; i < definitions.length; i++) {
    const token = definitions[i];
    if (i === 0 || tokenIs(definitions[i - 1], ',')) columnName = foldSqlIdentifier(token.value);
    const check = tokenIs(token, 'check') && tokenIs(definitions[i + 1], '(');
    const generates = columnName && generated.has(columnName) && tokenIs(token, 'as') && tokenIs(definitions[i + 1], '(');
    if (check || generates) {
      const expression = parenContents(definitions, i + 1);
      dependencies.push({
        kind: check ? 'CHECK' : 'generated column', name: columnName ?? 'sqlite_schema',
        columns: expression ? columnReferences(expression) : null,
        ...(generates ? { generates: columnName } : {}),
      });
      if (generates) generated.delete(columnName!);
    }
    // Ignore nested names and commas in a type, DEFAULT, CHECK or generated expression.
    if (tokenIs(token, '(')) {
      const contents = parenContents(definitions, i);
      if (contents) i += contents.length + 1;
    }
  }
  for (const name of generated) dependencies.push({ kind: 'generated column', name, columns: null });
  return dependencies;
}

export function sqliteQuery(db: any): { all: (sql: string, params?: unknown[]) => Promise<any[]> } {
  return {
    all: async (sql, params = []) => typeof db.all === 'function' ? db.all(sql, params)
      : typeof db.$queryRawUnsafe === 'function' ? db.$queryRawUnsafe(sql, ...params) : db.prepare(sql).all(...params),
  };
}

function sqliteTriggerTargetsSchema(tokens: SqlToken[] | null, schema: string): boolean {
  const on = tokens?.findIndex((token) => tokenIs(token, 'on')) ?? -1;
  // An unqualified TEMP trigger may have bound to this table. Keep it in scope.
  return !tokens || on < 0 || !tokenIs(tokens[on + 2], '.') ||
    foldSqlIdentifier(tokens[on + 1].value) === foldSqlIdentifier(schema);
}

export async function introspectSQLiteMarker(
  connection: any, name: string, plannedTable?: TableSchema,
): Promise<ResolvedMarker> {
  const db = sqliteQuery(connection);
  const databases = await db.all('PRAGMA database_list');
  // Unqualified SQLite names resolve in temp, then main, then attachment order.
  const attachments = databases.filter((row) => Number(row.seq) > 1)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  const schemas = [{ name: 'temp', file: '' }, { name: 'main' }, ...attachments];
  for (const { name: schema, file } of schemas) {
    const catalog = sqliteCatalog(schema);
    const [relation] = await db.all(
      "SELECT name, sql FROM " + catalog + " WHERE name = ? COLLATE NOCASE AND type IN ('table', 'view')",
      [name],
    );
    if (!relation) continue;
    if (schema === 'temp' || (schema !== 'main' && !file)) {
      throw new Error(`Cannot verify AuthFn marker on temporary table '${schema}.${name}'.`);
    }
    const [description] = await db.all('SELECT type FROM pragma_table_list(?) WHERE schema = ?', [relation.name, schema]);
    const [table] = await introspectSQLite(db, undefined, schema, name);
    const columns = await db.all('SELECT * FROM pragma_table_xinfo(?, ?)', [relation.name, schema]);
    if (description?.type !== 'table' || !table || columns.length === 0) {
      throw new Error('Cannot inspect resolved AuthFn OAuth token table ' + schema + '.' + name + '.');
    }
    const tokens = sqlTokens(relation.sql, 'sqlite');
    const dependencies = sqliteTableDependencies(tokens, columns);
    const tableColumns = new Set<string>(columns.map((column) => foldSqlIdentifier(column.name)));
    const conflictColumns = new Set(['rowid', 'oid', '_rowid_']);
    for (const column of columns) {
      if (Number(column.pk) > 0) conflictColumns.add(foldSqlIdentifier(column.name));
    }
    let keysResolved = true;
    for (const index of table.indexes) {
      const [definition] = await db.all("SELECT sql FROM " + catalog + " WHERE type = 'index' AND name = ?", [index.name]);
      const tokens = sqlTokens(definition?.sql, 'sqlite');
      const on = tokens?.findIndex((token) => tokenIs(token, 'on')) ?? -1;
      const open = tokens?.findIndex((token, i) => i > on && tokenIs(token, '(')) ?? -1;
      const directColumns = index.columns.filter((column) => column != null);
      const references = tokens && on >= 0 && open > on ? columnReferences(tokens.slice(open)) : null;
      const indexColumns = references ? [...directColumns, ...references] :
        (definition?.sql === null && directColumns.length === index.columns.length ? directColumns : null);
      dependencies.push({ kind: 'index', name: index.name, columns: indexColumns });
      if (index.isUnique) {
        if (!indexColumns) keysResolved = false;
        else for (const column of indexColumns) conflictColumns.add(foldSqlIdentifier(column));
      }
    }
    // An outer REPLACE can also hit a unique key introduced by this migration.
    const plannedColumns = new Set<string>();
    for (const [fieldName, field] of Object.entries(plannedTable?.fields ?? {})) {
      const column = foldSqlIdentifier(field.fieldName ?? fieldName);
      plannedColumns.add(column);
      if (field.unique) conflictColumns.add(column);
    }
    const plannedKeys = [
      ...(plannedTable?.indexes ?? []).filter((index) => index.unique),
      ...(plannedTable?.constraints ?? []).filter((constraint) => constraint.type === 'unique'),
    ];
    for (const key of plannedKeys) {
      const keyColumns = key.fields.map((field) => foldSqlIdentifier(plannedTable?.fields[field]?.fieldName ?? field));
      if (!keyColumns.length || keyColumns.some((column) => !tableColumns.has(column) && !plannedColumns.has(column))) {
        keysResolved = false;
      }
      for (const column of keyColumns) conflictColumns.add(column);
    }
    const generated = new Map(dependencies.filter(({ generates }) => generates !== undefined)
      .map(({ generates, columns }) => [generates, columns]));
    // Set iteration visits added members, following the inputs of generated keys transitively.
    for (const column of conflictColumns) {
      const inputs = generated.get(column);
      if (inputs === null) keysResolved = false;
      if (inputs) for (const input of inputs) conflictColumns.add(foldSqlIdentifier(input));
    }
    const triggerColumnsMetadata = {
      tableColumns,
      conflictColumns: keysResolved ? conflictColumns : null,
    };
    for (const triggerSchema of [schema, 'temp']) {
      const triggerCatalog = sqliteCatalog(triggerSchema);
      const triggers = await db.all("SELECT name, sql FROM " + triggerCatalog +
        " WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE", [relation.name]);
      for (const trigger of triggers) {
        const tokens = sqlTokens(trigger.sql, 'sqlite');
        if (triggerSchema === 'temp' && !sqliteTriggerTargetsSchema(tokens, schema)) continue;
        dependencies.push({
          kind: 'trigger', name: trigger.name,
          columns: triggerColumns(tokens, relation.name, triggerColumnsMetadata),
        });
      }
    }
    const foreignKeys = await db.all('SELECT "from" AS column_name FROM pragma_foreign_key_list(?, ?)', [relation.name, schema]);
    for (const key of foreignKeys) dependencies.push({
      kind: 'foreign key', name: key.column_name, columns: [key.column_name],
    });
    const actual = columns.find((column) => foldSqlIdentifier(column.name) === OAUTH_MARKER_COLUMN);
    const column = actual && {
      dialect: 'sqlite' as const, tableName: table.name, columnName: actual.name, dataType: actual.type,
      isNullable: Number(actual.notnull) === 0, defaultValue: actual.dflt_value, isPrimaryKey: Number(actual.pk) > 0,
      isUnique: false, isGenerated: Number(actual.hidden) !== 0,
    };
    return { table, metadata: { column, dependencies } };
  }
  return { metadata: { dependencies: [] } };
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

/**
 * Schema introspection utilities for different database types
 * Queries information_schema or equivalent to discover current database structure
 */

import { createHash } from 'node:crypto';
import type { TableSchema, FieldSchema } from '@superfunctions/db';
import type { AdapterConfig, PrismaConfig } from '../index.js';
import type { PostgresMarkerCatalog, PostgresSchemaObject } from './authfn-marker-schema.js';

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
  hasMarkerDependency?: boolean;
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

function postgresQuery(db: any, sql: string, params: unknown[] = []): Promise<{ rows: any[] }> {
  if (typeof db.query === 'function') return db.query(sql, params);
  return db.$queryRawUnsafe(sql, ...params).then((rows: any[]) => ({ rows }));
}

export interface PostgresVersionTracker {
  schema: string;
  table: string;
  namespace: string;
  version: string;
  timestamp?: string;
  versionType?: string;
  exactNamespace?: boolean;
}

export interface PostgresMigrationBatch {
  id: string;
  schema: string;
  trackerColumns: [string, string];
  members: Array<{ namespace: string; fromVersion: number; toVersion: number; schemaDigest: string }>;
}

const postgresBatchCommentPrefix = 'superfunctions-authfn-v4-batch:';
export function postgresBatchComment({ schema, table }: Pick<PostgresVersionTracker, 'schema' | 'table'>) {
  return `${postgresBatchCommentPrefix}${JSON.stringify([schema, table])}:`;
}
export const postgresHistoryReceiptComment = 'superfunctions-authfn-v4-kysely-history:v2';
export const postgresHistoryReceiptColumns = ['namespace', 'operation', 'tracker_row'];

export function postgresBatchTable(tracker: Pick<PostgresVersionTracker, 'table'>) {
  const hash = createHash('sha256').update(tracker.table).digest('hex').slice(0, 20);
  return `_superfunctions_migration_${hash}`;
}

export function postgresHistoryReceiptTable(tracker: Pick<PostgresVersionTracker, 'table'>) {
  return postgresBatchTable(tracker).replace('_migration_', '_history_');
}

// The reserved relation's catalog comment holds the manifest without changing the version tracker schema.
export async function readPostgresMigrationBatch(db: any, tracker: PostgresVersionTracker): Promise<PostgresMigrationBatch | undefined> {
  const name = postgresBatchTable(tracker);
  const prefix = postgresBatchComment(tracker);
  const row = await readPostgresReservedRelation(db, tracker.schema, name, false, prefix);
  if (!row) return undefined;
  if (row.schema !== tracker.schema) {
    throw new Error(`Cannot resume PostgreSQL migration batch: tracker ${tracker.schema}.${tracker.table} moved or changed. Restore the original tracker and batch record from schema ${row.schema}.`);
  }
  const invalid = new Error(`Cannot verify PostgreSQL migration batch record ${tracker.schema}.${name}. Check the reserved relation and resume with the original migration files.`);
  if (row.kind !== 'r' || !row.batch_comment?.startsWith(prefix)) throw invalid;
  const identity = row.batch_comment.match(/:(\d+):(\d+)$/);
  if (!identity) throw invalid;
  const [suffix, schemaOid, trackerOid] = identity;
  let batch: PostgresMigrationBatch;
  try {
    batch = JSON.parse(row.batch_comment.slice(prefix.length, -suffix.length));
  } catch {
    throw invalid;
  }
  if (typeof batch?.id !== 'string' || !batch.id || typeof batch.schema !== 'string' || !batch.schema ||
    batch.trackerColumns?.[0] !== tracker.namespace || batch.trackerColumns?.[1] !== tracker.version ||
    !Array.isArray(batch.members) || batch.members.length < 2 || batch.members.some((member) =>
      typeof member?.namespace !== 'string' || typeof member.schemaDigest !== 'string' || !Number.isSafeInteger(member.fromVersion) ||
      !Number.isSafeInteger(member.toVersion) || member.fromVersion < 0 || member.fromVersion >= member.toVersion) ||
    new Set(batch.members.map(({ namespace }) => namespace)).size !== batch.members.length) throw invalid;
  const { rows: [current] } = await postgresQuery(db,
    `SELECT pg_catalog.to_regnamespace(pg_catalog.quote_ident($1))::pg_catalog.oid::pg_catalog.text AS schema_oid,
      pg_catalog.to_regclass($2)::pg_catalog.oid::pg_catalog.text AS tracker_oid`,
    [batch.schema, `${quotePostgresIdentifier(tracker.schema)}.${quotePostgresIdentifier(tracker.table)}`]);
  if (current?.schema_oid !== schemaOid) {
    throw new Error(`Cannot resume PostgreSQL migration batch ${batch.id}: recorded application schema ${batch.schema} changed. Restore the original schema before retrying.`);
  }
  if (current.tracker_oid !== trackerOid) {
    throw new Error(`Cannot resume PostgreSQL migration batch ${batch.id}: recorded tracker ${tracker.schema}.${tracker.table} changed. Restore the original tracker before retrying.`);
  }
  return batch;
}

export function postgresHistoryReceiptMismatch(oid: string) {
  return `(SELECT pg_catalog.string_agg(problem, ', ' ORDER BY problem) FROM (
    SELECT 'column ' || COALESCE(expected.name, actual.name) AS problem
    FROM pg_catalog.unnest(ARRAY[${postgresHistoryReceiptColumns.map((name) => `'${name}'`).join(', ')}]) expected(name)
    FULL JOIN (SELECT attname::pg_catalog.text AS name, atttypid, attnotnull, attgenerated, attidentity, col.collisdeterministic
      FROM pg_catalog.pg_attribute LEFT JOIN pg_catalog.pg_collation col ON col.oid = attcollation
      WHERE attrelid = ${oid} AND attnum > 0 AND NOT attisdropped) actual USING (name)
    WHERE expected.name IS NULL OR NOT COALESCE(actual.atttypid = 'pg_catalog.text'::pg_catalog.regtype
      AND actual.attnotnull AND actual.attgenerated = '' AND actual.attidentity = '' AND actual.collisdeterministic, false)
    UNION ALL SELECT 'constraint ' || conname::pg_catalog.text
      FROM pg_catalog.pg_constraint WHERE conrelid = ${oid} AND contype <> 'n'
    UNION ALL SELECT 'index ' || idx.relname::pg_catalog.text
      FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
      WHERE i.indrelid = ${oid} AND (i.indisunique OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL)
        AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid = i.indrelid AND conindid = i.indexrelid)
    UNION ALL SELECT 'trigger ' || tgname::pg_catalog.text
      FROM pg_catalog.pg_trigger WHERE tgrelid = ${oid} AND NOT tgisinternal
    UNION ALL SELECT 'rule ' || rulename::pg_catalog.text
      FROM pg_catalog.pg_rewrite WHERE ev_class = ${oid}
    UNION ALL SELECT 'inheritance child ' || inhrelid::pg_catalog.regclass::pg_catalog.text
      FROM pg_catalog.pg_inherits WHERE inhparent = ${oid}
    UNION ALL SELECT 'partition of ' || i.inhparent::pg_catalog.regclass::pg_catalog.text
      FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
      WHERE i.inhrelid = ${oid} AND c.relispartition
    UNION ALL SELECT 'row-level security' FROM pg_catalog.pg_class WHERE oid = ${oid} AND relrowsecurity
  ) mismatches)`;
}

export async function assertPostgresHistoryReceiptTarget(db: any, tracker: PostgresVersionTracker) {
  const name = postgresHistoryReceiptTable(tracker);
  const row = await readPostgresReservedRelation(db, tracker.schema, name, true);
  if (row && (row.kind !== 'r' || row.batch_comment !== postgresHistoryReceiptComment || row.mismatch)) {
    throw new Error(`Cannot verify PostgreSQL migration history receipts at ${tracker.schema}.${name}` +
      `${row.mismatch ? `: incompatible ${row.mismatch}` : ''}. Check the reserved relation before retrying.`);
  }
}

async function readPostgresReservedRelation(db: any, schema: string, name: string, receipt = false, batchPrefix?: string) {
  const { rows: [row] } = await postgresQuery(db, `
    SELECT pg_catalog.obj_description(c.oid, 'pg_class') AS batch_comment, c.relkind::pg_catalog.text AS kind,
      n.nspname::pg_catalog.text AS schema
      ${receipt ? `, ${postgresHistoryReceiptMismatch('c.oid')} AS mismatch` : ''}
    FROM pg_catalog.pg_namespace n
    LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = $2 AND c.relpersistence = 'p'
    WHERE (n.nspname = $1 OR pg_catalog.starts_with(pg_catalog.obj_description(c.oid, 'pg_class'), $3)) AND EXISTS (
      SELECT FROM pg_catalog.pg_type t WHERE t.typnamespace = n.oid AND t.typname = $2
      UNION ALL SELECT FROM pg_catalog.pg_class r WHERE r.relnamespace = n.oid AND r.relname = $2
    )
    ORDER BY (n.nspname = $1), n.nspname LIMIT 1
  `, [schema, name, batchPrefix ?? null]);
  return row;
}

export function quotePostgresIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function postgresSchemaVersion(value: unknown, namespace: string): number {
  const version = typeof value === 'bigint' || (typeof value === 'string' && /^\d+(?:\.0+)?$/.test(value)) ? Number(value) : value;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    throw new Error(`Cannot verify PostgreSQL tracker version for ${namespace}: expected a nonnegative safe integer.`);
  }
  return version;
}

export function assertPostgresTrackerVersion(tracker: PostgresVersionTracker, version: number) {
  const type = tracker.versionType;
  const numeric = /^numeric\((\d+),(-?\d+)\)$/.exec(type ?? '');
  const limit = type === 'smallint' ? 32767 : type === 'integer' ? 2147483647 : Number.MAX_SAFE_INTEGER;
  const scale = numeric ? Number(numeric[2]) : 0;
  const digits = String(version);
  if (!Number.isSafeInteger(version) || version < 0 || version > limit || (numeric && version !== 0 &&
    (digits.length > Number(numeric[1]) - scale || (scale < 0 && !digits.endsWith('0'.repeat(-scale)))))) {
    throw new Error(`PostgreSQL tracker version column ${tracker.schema}.${tracker.table}.${tracker.version} (${type}) cannot store version ${version} exactly.`);
  }
}

export async function readPostgresTrackedVersion(db: any, tracker: PostgresVersionTracker, namespace: string, requireRow = false): Promise<number> {
  const [schema, table, key, version] = [tracker.schema, tracker.table, tracker.namespace, tracker.version].map(quotePostgresIdentifier);
  const { rows } = await postgresQuery(db, `SELECT ${version} AS version FROM ${schema}.${table} WHERE ${key} = $1 LIMIT 2`, [namespace]);
  if ((requireRow && rows.length === 0) || rows.length > 1) {
    const problem = rows.length ? 'multiple rows for' : 'missing';
    throw new Error(`Cannot verify PostgreSQL tracker ${schema}.${table}: ${problem} namespace ${namespace}. Check the original tracker rows before retrying.`);
  }
  return rows.length ? postgresSchemaVersion(rows[0].version, namespace) : 0;
}

function prismaPostgresDatasourceSchema(client: any): string | undefined {
  const engine = client._engineConfig;
  const adapter = engine?.adapter;
  if (adapter) {
    // Prisma's PostgreSQL driver adapters take the schema from their options.
    if ('options' in adapter && ['@prisma/adapter-pg', '@prisma/adapter-neon'].includes(adapter.adapterName)) {
      return adapter.options?.schema ?? 'public';
    }
    return undefined;
  }
  const entries = Object.entries<{ url: { value?: string; fromEnvVar?: string } }>(engine?.inlineDatasources ?? {});
  if (entries.length !== 1) return undefined;
  const [[name, { url }]] = entries;
  const source = engine.overrideDatasources?.[name]?.url ?? url.value
    ?? (url.fromEnvVar && (process.env[url.fromEnvVar] ?? engine.env?.[url.fromEnvVar]));
  if (typeof source !== 'string' || !URL.canParse(source)) return undefined;
  const datasource = new URL(source);
  if (!['postgres:', 'postgresql:'].includes(datasource.protocol)) return undefined;
  return datasource.searchParams.getAll('schema').at(-1) ?? 'public';
}

function prismaPostgresModel(config: PrismaConfig | undefined, delegate: string | undefined) {
  const client = config?.prisma;
  if (!delegate || !client?.[delegate]) return undefined;
  const model = Object.entries<any>(client._runtimeDataModel?.models ?? {}).find(([name]) =>
    name === delegate || name[0].toLowerCase() + name.slice(1) === delegate);
  if (!model) return undefined;
  const [name, definition] = model;
  const source = client._engineConfig?.inlineSchema;
  // Some generated clients prune @@schema from the runtime model. Use a datasource
  // default only with positive evidence that it applies to this model.
  const code = typeof source === 'string' ? source.replaceAll(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, ' ') : '';
  const datasource = /\bdatasource\s+\w+\s*\{([^}]*)\}/.exec(code);
  const singleSchemaSource = datasource && !/\bschemas\s*=/.test(datasource[1]) && !/@@\s*schema\b/.test(code);
  const usesDefault = definition.schema == null && (source === undefined ? definition.schema === null : singleSchemaSource);
  return {
    table: definition.dbName ?? name,
    schema: usesDefault ? prismaPostgresDatasourceSchema(client) : definition.schema,
    fields: definition.fields,
  };
}

async function postgresTrackerDefinition(config: AdapterConfig) {
  let schema: string | undefined;
  let table: string | undefined;
  let namespace = 'namespace';
  let version = 'version';
  let timestamps = ['updated_at', 'appliedAt'];
  let label = '_superfunctions_schema_versions';
  if (config.type === 'kysely') {
    label = config.kysely?.schemaVersionsTable ?? label;
    const names = label.split('.');
    if (!label.includes(' as ') && names.length === 1) [table] = names;
    if (!label.includes(' as ') && names.length === 2) [schema, table] = names.map((name) => name.trim());
  } else if (config.type === 'drizzle' && config.drizzle?.schemaVersionsTable) {
    const { getTableConfig } = await import('drizzle-orm/pg-core');
    const definition = config.drizzle.schemaVersionsTable;
    ({ schema, name: table } = getTableConfig(definition));
    namespace = definition.namespace.name;
    version = definition.version.name;
    if (definition.appliedAt) timestamps = [definition.appliedAt.name];
    label = [schema, table].filter(Boolean).join('.');
  } else if (config.type === 'prisma') {
    const delegate = config.prisma?.schemaVersionsTable;
    const model = prismaPostgresModel(config.prisma, delegate);
    schema = model?.schema;
    table = schema ? model?.table : undefined;
    label = [delegate ?? label, model && `(table ${model.table})`].filter(Boolean).join(' ');
    const mapped = (field: string) => model?.fields?.find(({ name }: { name: string }) => name === field)?.dbName ?? field;
    namespace = mapped('namespace');
    version = mapped('version');
    timestamps = [mapped('appliedAt'), 'updated_at'];
  }
  return { schema, table, namespace, version, timestamps, label };
}

export function resolvePostgresVersionTracker(db: any, config: AdapterConfig, required?: true, namespaces?: string[]): Promise<PostgresVersionTracker>;
export function resolvePostgresVersionTracker(db: any, config: AdapterConfig, required: false, namespaces?: string[]): Promise<PostgresVersionTracker | undefined>;
export async function resolvePostgresVersionTracker(db: any, config: AdapterConfig, required = true, namespaces: string[] = []): Promise<PostgresVersionTracker | undefined> {
  const { schema, table, namespace, version, timestamps, label } = await postgresTrackerDefinition(config);
  const unresolved = `Cannot verify PostgreSQL schema version tracker ${label} for ${config.type}. Use a configured persistent tracker with a resolvable schema, namespace and version columns.`;
  if (!table) {
    if (!required) return undefined;
    throw new Error(unresolved);
  }
  const ownBatchPrefix = schema ? postgresBatchComment({ schema, table }) : null;
  const { rows: [resolved] } = await postgresQuery(db, `
    SELECT n.nspname::pg_catalog.text AS schema, c.relname::pg_catalog.text AS table,
      ARRAY(SELECT a.attname::pg_catalog.text FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS tracker_columns,
      (SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = $5 AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity <> 'a'
        AND a.atttypid = ANY (ARRAY['pg_catalog.int2', 'pg_catalog.int4', 'pg_catalog.int8', 'pg_catalog.numeric']::pg_catalog.regtype[])) AS version_type,
      EXISTS (SELECT FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
        LEFT JOIN pg_catalog.pg_collation col ON col.oid = a.attcollation
        WHERE a.attrelid = c.oid AND a.attname = $7 AND NOT a.attisdropped
          AND (t.typtype = 'e' OR (col.collisdeterministic AND
            t.oid IN ('pg_catalog.text'::pg_catalog.regtype, 'pg_catalog.varchar'::pg_catalog.regtype)))) AS exact_namespace,
      (c.relkind IN ('r', 'p') AND c.relpersistence IN ('p', 'u')) AS persistent_tracker,
      ${postgresRelationKind} AS kind,
      ARRAY(SELECT sn.nspname::pg_catalog.text
        FROM pg_catalog.pg_class shadow JOIN pg_catalog.pg_namespace sn ON sn.oid = shadow.relnamespace
        WHERE $1::pg_catalog.text IS NULL AND shadow.relname = $2
          AND shadow.oid IS DISTINCT FROM c.oid AND shadow.relkind IN ('r', 'p') AND shadow.relpersistence IN ('p', 'u')
          AND ($3::pg_catalog.bool OR EXISTS (SELECT FROM pg_catalog.pg_class batch WHERE batch.relname = $4
            AND batch.relnamespace IN (c.relnamespace, shadow.relnamespace)))
      ) AS other_schemas,
      ARRAY(SELECT record.description FROM pg_catalog.pg_class batch
        CROSS JOIN LATERAL (SELECT pg_catalog.obj_description(batch.oid, 'pg_class') AS description) record
        WHERE batch.relpersistence = 'p' AND pg_catalog.starts_with(batch.relname, '_superfunctions_migration_')
          AND pg_catalog.starts_with(record.description, $6)
          AND (($1::pg_catalog.text IS NULL AND batch.relname = $4 AND batch.relnamespace IS DISTINCT FROM c.relnamespace)
            OR ($1 IS NOT NULL AND batch.relname = $4 AND batch.relnamespace IS DISTINCT FROM c.relnamespace
              AND NOT pg_catalog.starts_with(record.description, $8)
              AND NOT EXISTS (SELECT FROM pg_catalog.pg_class own_batch
                WHERE own_batch.relnamespace = c.relnamespace AND own_batch.relname = $4
                  AND pg_catalog.substring(pg_catalog.obj_description(own_batch.oid, 'pg_class'), ':([0-9]+):[0-9]+$')
                    <> pg_catalog.substring(record.description, ':([0-9]+):[0-9]+$')))
            OR (batch.relname <> $4 AND record.description LIKE '%:' || c.oid::pg_catalog.text))
        ORDER BY batch.relnamespace
      ) AS displaced_batches
    FROM (SELECT pg_catalog.to_regclass(CASE WHEN $1::pg_catalog.text IS NULL
      THEN pg_catalog.quote_ident($2) ELSE pg_catalog.format('%I.%I', $1, $2) END) AS oid) visible
    LEFT JOIN pg_catalog.pg_class c ON c.oid = visible.oid
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  `, [schema ?? null, table, required, postgresBatchTable({ table }), version, postgresBatchCommentPrefix, namespace, ownBatchPrefix]);
  if (resolved?.other_schemas?.length) {
    const visible = resolved.schema ? `${resolved.kind} ${resolved.schema}.${table}` : 'no visible relation';
    const other = resolved.other_schemas.map((name: string) => `${name}.${table}`).join(', ');
    throw new Error(`${unresolved} Found ${visible}; other tracker candidates: ${other}.`);
  }
  if (resolved?.displaced_batches?.length) {
    const recorded = resolved.displaced_batches.flatMap((comment: string) => {
      const identity = /^(\["(?:[^"\\]|\\.)*","(?:[^"\\]|\\.)*"\]):(\{.*\}):\d+:\d+$/.exec(comment.slice(postgresBatchCommentPrefix.length));
      try {
        if (!identity) return [table];
        const [originalSchema, originalTable] = JSON.parse(identity[1]);
        const original = `${originalSchema}.${originalTable}`;
        if (!schema || originalTable !== table || schema === originalSchema) return [original];
        // A qualified tracker without its own verified batch cannot replace the tracker of an overlapping member.
        const batch: PostgresMigrationBatch = JSON.parse(identity[2]);
        return batch.members.some(({ namespace }) => namespaces.includes(namespace)) ? [`${original} for application schema ${batch.schema}`] : [];
      } catch {
        return [table];
      }
    }).join(', ');
    if (recorded) throw new Error(`${unresolved} A migration batch still references tracker ${recorded}. Restore the original tracker before retrying.`);
  }
  if (!resolved?.schema || !resolved.persistent_tracker || ![namespace, version].every((name) => resolved.tracker_columns.includes(name))) {
    if (!required) {
      if (!schema || !ownBatchPrefix || !(await readPostgresReservedRelation(db, schema, postgresBatchTable({ table }), false, ownBatchPrefix))?.batch_comment?.startsWith(ownBatchPrefix)) return undefined;
    }
    throw new Error(unresolved);
  }
  if (required && !resolved.version_type) throw new Error(`Cannot verify PostgreSQL tracker version column ${resolved.schema}.${table}.${version}: expected writable integer or numeric storage.`);
  return { schema: resolved.schema, table: resolved.table, namespace, version,
    versionType: resolved.version_type, exactNamespace: resolved.exact_namespace,
    timestamp: timestamps.find((name) => resolved.tracker_columns.includes(name)) };
}

const postgresRelationKind = `CASE c.relkind
  WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view'
  WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' WHEN 'i' THEN 'index'
  WHEN 'I' THEN 'partitioned index' WHEN 'f' THEN 'foreign table'
  WHEN 'c' THEN 'composite type' ELSE 'relation' END`;

/**
 * Introspect PostgreSQL database schema
 */
export async function introspectPostgres(
  db: any,
  schema: string = 'public',
  tableFilter?: string | { resolvedTable: string }
): Promise<DatabaseTable[]> {
  const tablePrefix = typeof tableFilter === 'string' ? tableFilter : undefined;
  // Query tables unless the caller already resolved one in the catalog.
  const tablesQuery = `
    SELECT table_name::pg_catalog.text
    FROM information_schema.tables 
    WHERE table_schema = $1 
      AND table_type = 'BASE TABLE'
      ${tablePrefix ? `AND table_name LIKE $2` : ''}
    ORDER BY table_name
  `;
  const tableParams = tablePrefix ? [schema, `${tablePrefix}%`] : [schema];
  const tables = typeof tableFilter === 'object'
    ? [{ table_name: tableFilter.resolvedTable }]
    : (await postgresQuery(db, tablesQuery, tableParams)).rows;

  const result: DatabaseTable[] = [];

  for (const { table_name } of tables) {
    // Query columns
    const columnsQuery = `
      SELECT
        c.column_name::pg_catalog.text,
        pg_catalog.regexp_replace(c.data_type::pg_catalog.text, '^pg_catalog[.]', '') AS data_type,
        c.character_maximum_length,
        c.is_nullable,
        c.column_default,
        c.domain_name::pg_catalog.text,
        c.is_generated,
        CASE WHEN pk.column_name IS NOT NULL THEN true ELSE false END as is_primary_key,
        CASE WHEN uq.column_name IS NOT NULL THEN true ELSE false END as is_unique
      FROM information_schema.columns c
      LEFT JOIN (
        SELECT DISTINCT ku.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage ku
          USING (constraint_catalog, constraint_schema, constraint_name, table_catalog, table_schema, table_name)
        WHERE tc.table_schema = $1
          AND tc.table_name = $2
          AND tc.constraint_type = 'PRIMARY KEY'
      ) pk ON c.column_name = pk.column_name
      LEFT JOIN (
        SELECT DISTINCT ku.column_name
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
    const columns = await postgresQuery(db, columnsQuery, [schema, table_name]); // NOSONAR S9382: Bound catalog reads on the shared connection.

    // Query indexes
    const indexesQuery = `
      SELECT
        i.indexname::pg_catalog.text AS name,
        i.tablename::pg_catalog.text,
        ARRAY_AGG(a.attname::pg_catalog.text ORDER BY key.position) as columns,
        ix.indisunique as is_unique
      FROM pg_catalog.pg_indexes i
      JOIN pg_catalog.pg_class c ON c.relname = i.indexname
      JOIN pg_catalog.pg_namespace index_ns ON index_ns.oid = c.relnamespace
      JOIN pg_catalog.pg_index ix ON ix.indexrelid = c.oid
      CROSS JOIN LATERAL pg_catalog.unnest(ix.indkey) WITH ORDINALITY AS key(attnum, position)
      LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = key.attnum
      WHERE i.schemaname = $1
        AND index_ns.nspname = $1
        AND i.tablename = $2
        AND key.position <= ix.indnkeyatts
      GROUP BY i.indexname, i.tablename, ix.indisunique
    `;
    const indexes = await postgresQuery(db, indexesQuery, [schema, table_name]); // NOSONAR S9382: Bound catalog reads on the shared connection.

    result.push({
      name: table_name,
      schema,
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
        columns: idx.columns.filter((column: string | null) => column !== null),
        isUnique: idx.is_unique,
      })).filter((index: DatabaseIndex) => index.columns.length > 0),
      constraints: [],
    });
  }

  return result;
}

export interface PostgresMigrationTable {
  name: string;
  model: string;
  namespace: string;
  token?: boolean;
  /** The AuthFn configuration declares the OAuth token model. */
  declared?: boolean;
}

export async function resolvePostgresMigrationTarget(
  db: any, names: string[], { recordedSchema, verifyCandidates, requireBatchAnchor, anchors, pendingTables, adapter }: {
    recordedSchema?: string;
    verifyCandidates: boolean;
    requireBatchAnchor: boolean;
    anchors: string[];
    pendingTables: PostgresMigrationTable[];
    adapter: AdapterConfig;
  },
) {
  const { rows } = await postgresQuery(db, `
    SELECT target.name, n.nspname::pg_catalog.text AS schema, ${postgresRelationKind} AS kind,
      pg_catalog.current_schema()::pg_catalog.text AS creation_schema,
      ARRAY(SELECT path.schema::pg_catalog.text FROM pg_catalog.unnest(pg_catalog.current_schemas(false)) AS path(schema)
        WHERE path.schema NOT IN ('pg_catalog', 'information_schema')) AS creation_schemas,
      pg_catalog.to_regnamespace(pg_catalog.quote_ident($2::pg_catalog.text)) IS NOT NULL AS recorded_schema_exists,
      EXISTS (SELECT FROM pg_catalog.pg_class recorded JOIN pg_catalog.pg_namespace rn ON rn.oid = recorded.relnamespace
        WHERE rn.nspname = $2 AND recorded.relname = target.name AND recorded.relkind = 'r') AS recorded_table_exists,
      ARRAY(SELECT candidate.nspname::pg_catalog.text
        FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace candidate ON candidate.oid = relation.relnamespace
        WHERE $3 AND relation.relname = target.name AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND candidate.nspname = ANY(pg_catalog.current_schemas(true))
        ORDER BY candidate.nspname) AS candidate_schemas,
      pg_catalog.current_setting('max_identifier_length')::pg_catalog.int4 AS identifier_limit
    FROM (SELECT 1) settings
    LEFT JOIN pg_catalog.unnest($1::pg_catalog.text[]) WITH ORDINALITY AS target(name, position) ON true
    LEFT JOIN pg_catalog.pg_class c ON c.oid = pg_catalog.to_regclass(pg_catalog.quote_ident(target.name))
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    ORDER BY target.position
  `, [[...new Set(names)], recordedSchema ?? null, verifyCandidates && !recordedSchema]);
  const firstTable = rows.find(({ name, kind }) => anchors.includes(name) && (kind === 'table' || kind === 'partitioned table'));
  const creationSchema: string | undefined = rows[0]?.creation_schema;
  let qualifiedSchema: string | undefined;
  if (!recordedSchema && !firstTable && creationSchema) {
    for (const target of pendingTables) {
      const resolved = await postgresModelMapping(adapter, target, creationSchema); // NOSONAR S9382: Use the first verified pending mapping in planning order.
      const mapping = resolved?.mapping;
      if (mapping?.table === target.name && mapping.schema && rows[0].creation_schemas.includes(mapping.schema)) {
        qualifiedSchema = mapping.schema;
        break;
      }
    }
  }
  const schema: string | undefined = recordedSchema ?? firstTable?.schema ?? qualifiedSchema ?? creationSchema;
  if (recordedSchema && !rows[0]?.recorded_schema_exists) {
    throw new Error(`Cannot resume PostgreSQL migration batch: recorded application schema ${recordedSchema} is missing.`);
  }
  if (!schema) throw new Error(`Cannot resolve a PostgreSQL application schema for the AuthFn upgrade (${names.join(', ')}). Check search_path and retry.`);
  if (schema.startsWith('pg_temp_')) {
    throw new Error(`Cannot plan the AuthFn upgrade in temporary PostgreSQL schema ${schema} (${names.join(', ')}). Set search_path to a persistent application schema and retry.`);
  }
  if (schema === 'pg_catalog' || schema === 'information_schema') {
    throw new Error(`Cannot plan the AuthFn upgrade in PostgreSQL system schema ${schema}. Set search_path to the application schema and retry.`);
  }
  for (const relation of rows) {
    if (!recordedSchema && relation.schema && relation.schema !== schema) {
      throw new Error(`Cannot plan the AuthFn upgrade in PostgreSQL schema ${schema}: ` +
        `${relation.kind} ${relation.schema}.${relation.name} resolves outside the introspected schema. ` +
        'Set search_path to the application schema and check table visibility, or generate other libraries separately.');
    }
  }
  const visibleSchemas = new Map<string, string>(rows.filter((row) => row.schema).map((row) => [row.name, row.schema]));
  const existingTables = new Set<string>(rows.filter((row) => recordedSchema ? row.recorded_table_exists : row.kind === 'table').map((row) => row.name));
  const ambiguousTables = new Map<string, string[]>(rows.filter((row) => row.candidate_schemas?.length > 1)
    .map((row) => [row.name, row.candidate_schemas]));
  // An existing sibling table can be a shadow even when its name is unique on search_path.
  const freshBatch = requireBatchAnchor && !recordedSchema
    ? { creationCandidates: rows[0].creation_schemas as string[], hasPlannedTable: Boolean(firstTable) }
    : undefined;
  const requireQualifiedPendingModels = qualifiedSchema !== undefined && qualifiedSchema !== creationSchema;
  return { schema, identifierLimit: Number(rows[0].identifier_limit), visibleSchemas, existingTables, ambiguousTables,
    freshBatch, requireQualifiedPendingModels };
}

export async function introspectPostgresMigrationTables(
  db: any, schema: string, targets: PostgresMigrationTable[], adapter: AdapterConfig,
  appliedTables: PostgresMigrationTable[], resolution: Awaited<ReturnType<typeof resolvePostgresMigrationTarget>>,
): Promise<DatabaseTable[]> {
  let mappedSchema = false;
  for (const target of [...appliedTables, ...targets]) {
    const token = target.token ? { required: false, declared: target.declared, visibleSchema: resolution.visibleSchemas.get(target.name),
      missing: !resolution.existingTables.has(target.name) } : undefined;
    const mapped = await assertPostgresModelTarget(adapter, target, schema, token, resolution.ambiguousTables.get(target.name)); // NOSONAR S9382: Report the first invalid mapping in planning order.
    if (resolution.requireQualifiedPendingModels && !mapped && !resolution.existingTables.has(target.name) && targets.includes(target)) {
      throw new Error(`Cannot verify PostgreSQL table for ${target.namespace}.${target.model}: creating ${schema}.${target.name} outside the current schema requires a schema-qualified model mapping.`);
    }
    mappedSchema ||= mapped;
  }
  const freshBatch = resolution.freshBatch;
  if (!mappedSchema && freshBatch && (freshBatch.creationCandidates.length > 1 || !freshBatch.hasPlannedTable)) {
    const reason = freshBatch.creationCandidates.length > 1
      ? `${freshBatch.creationCandidates.join(', ')} are possible creation schemas`
      : `no planned table exists in ${schema}`;
    throw new Error(`Cannot verify the PostgreSQL application schema for the mixed migration: ${reason}. ` +
      'Set search_path to the schema containing the application tables or supply a qualified model mapping.');
  }
  return targets.length ? introspectPostgres(db, schema) : [];
}

async function drizzlePostgresModel(
  registry: Record<string, unknown>, { name, model, namespace }: PostgresMigrationTable, schema: string, required: boolean, token: boolean,
) {
  const { is } = await import('drizzle-orm');
  const { getTableConfig, PgTable } = await import('drizzle-orm/pg-core');
  const isNamespaced = (key: string) => key.endsWith(model) && key.slice(0, -model.length).includes('default');
  const definition = registry[model];
  if (Object.hasOwn(registry, model) && is(definition, PgTable)) {
    const table = getTableConfig(definition);
    // Drizzle's factory uses the library namespace "default" when namespacing is enabled.
    for (const [key, entry] of Object.entries(registry)) {
      if (!isNamespaced(key)) continue;
      if (!is(entry, PgTable)) throw new Error(`Cannot verify PostgreSQL Drizzle mapping for ${namespace}.${model}: unsupported definition at ${key}. Expected a table at ${schema}.${name}.`);
      const alternative = getTableConfig(entry);
      if (alternative.schema !== table.schema || alternative.name !== table.name) {
        throw new Error(`Cannot verify PostgreSQL Drizzle mapping for ${namespace}.${model}: ${model} maps to ${table.schema ?? 'search_path'}.${table.name}, while ${key} maps to ${alternative.schema ?? 'search_path'}.${alternative.name}. Remove the ambiguous runtime mapping and retry.`);
      }
    }
    return { table: table.name, schema: table.schema };
  }
  const candidates = Object.entries(registry).flatMap(([key, entry]) => {
    const table = is(entry, PgTable) ? getTableConfig(entry) : undefined;
    if (!isNamespaced(key) && !(token && (key.endsWith(model) || key.endsWith(`${model}es`) || table?.name === name))) return [];
    return [table ? `${key} (${table.schema ?? 'search_path'}.${table.name})` : key];
  });
  if (required || Object.hasOwn(registry, model) || candidates.length) {
    // The CLI config exposes the registry but no runtime namespace manager settings.
    const keys = candidates.length ? candidates.join(', ') : '(none)';
    throw new Error(`Cannot verify PostgreSQL Drizzle mapping for ${namespace}.${model}: expected the runtime key ${model}, candidate keys: ${keys}. Provide the mapping for the active adapter configuration and retry.`);
  }
  return undefined;
}

async function postgresModelMapping(adapter: AdapterConfig, target: PostgresMigrationTable, schema: string, token?: { required: boolean }) {
  if (adapter.type === 'prisma' && adapter.prisma) {
    const delegate = adapter.prisma.modelMap?.[target.model];
    if (token?.required || delegate) return { kind: 'Prisma', mapping: prismaPostgresModel(adapter.prisma, delegate) };
  } else if (adapter.type === 'drizzle' && adapter.drizzle?.schema) {
    const mapping = await drizzlePostgresModel(adapter.drizzle.schema, target, schema, token?.required ?? false, Boolean(token));
    if (mapping) return { kind: 'Drizzle', mapping };
  }
  return undefined;
}

async function assertPostgresModelTarget(
  adapter: AdapterConfig, target: PostgresMigrationTable, schema: string,
  token?: { required: boolean; declared?: boolean; visibleSchema?: string; missing?: boolean },
  candidates?: string[],
) {
  const { model, name, namespace } = target;
  const label = token ? 'AuthFn token table' : `table for ${namespace}.${model}`;
  const verify = (kind: string, model?: { schema?: string; table: string }) => {
    const visible = token?.visibleSchema ?? schema;
    if (model && model.schema === schema && model.table === name && visible === schema) {
      if (token?.missing) throw new Error(`Cannot verify PostgreSQL ${label} ${schema}.${name}: the mapped table is missing.`);
      return;
    }
    const mapped = `${model?.schema ?? '(unknown schema)'}.${model?.table ?? name}`;
    throw new Error(`Cannot verify PostgreSQL ${label}: ${kind} maps to ${mapped}. PostgreSQL search_path targets ${visible}.${name}. Expected ${schema}.${name}. Verify the mapping and search_path before retrying.`);
  };
  const resolved = await postgresModelMapping(adapter, target, schema, token);
  const mapping = resolved?.mapping;
  if (resolved) {
    verify(resolved.kind, resolved.kind === 'Drizzle' && mapping
      ? { table: mapping.table, schema: mapping.schema ?? schema } : mapping);
  }
  // Without a qualified mapping the runtime resolves the existing token table through search_path.
  if (token?.missing !== undefined && !mapping?.schema && (token.missing ? token.declared || token.visibleSchema : token.visibleSchema !== schema)) {
    const kind = adapter.type[0].toUpperCase() + adapter.type.slice(1);
    const problem = token.missing
      ? `the table is missing${token.visibleSchema ? ` and search_path resolves ${token.visibleSchema}.${name}` : ''}`
      : 'the table is not visible on search_path';
    throw new Error(`Cannot verify PostgreSQL AuthFn token table ${schema}.${name}: ${problem} for the unqualified ${kind} mapping. Qualify the mapping or restore table visibility before retrying.`);
  }
  if (candidates && !mapping?.schema) {
    throw new Error(`Cannot verify the PostgreSQL application schema for ${namespace}.${model}: ` +
      `${candidates.map((candidate) => `${candidate}.${name}`).join(', ')} match. Set search_path to one application schema or supply a qualified model mapping.`);
  }
  return Boolean(mapping?.schema);
}

/** Resolve the same relation the application would use, including search_path shadowing. */
export async function introspectPostgresMarker(
  db: any, name: string, marker: string, indexNames: string[],
  options?: { adapter: AdapterConfig; namespace: string; required: boolean; creationSchema?: string; recordedSchema?: string; visibleSchema?: string; candidates?: string[] },
): Promise<PostgresMarkerCatalog> {
  const { rows: [relation] } = await postgresQuery(db, `
    SELECT c.oid::pg_catalog.text, n.nspname::pg_catalog.text AS schema, c.relkind::pg_catalog.text, c.relpersistence::pg_catalog.text,
      c.relrowsecurity OR c.relforcerowsecurity AS row_security,
      EXISTS (SELECT FROM pg_catalog.pg_inherits WHERE inhrelid = c.oid OR inhparent = c.oid) AS inherits,
      a.attnum, pg_catalog.current_schema()::pg_catalog.text AS creation_schema,
      pg_catalog.current_setting('server_encoding') AS encoding,
      pg_catalog.current_setting('max_identifier_length')::pg_catalog.int4 AS identifier_limit
    FROM (SELECT pg_catalog.to_regclass(CASE WHEN $3::pg_catalog.text IS NULL THEN pg_catalog.quote_ident($1)
      ELSE pg_catalog.format('%I.%I', $3, $1) END) AS oid) target
    LEFT JOIN pg_catalog.pg_class c ON c.oid = target.oid
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = $2 AND NOT a.attisdropped
  `, [name, marker, options?.recordedSchema ?? null]);
  const unresolvedSchema = `Cannot resolve a PostgreSQL schema for AuthFn token table ${name}.`;
  let schema = relation?.schema ?? options?.recordedSchema ?? options?.creationSchema ?? relation?.creation_schema;
  if (!schema) throw new Error(unresolvedSchema);
  const { oid, attnum, encoding, identifier_limit } = relation;
  if (options) {
    const qualified = await assertPostgresModelTarget(options.adapter, { name, namespace: options.namespace, model: 'oauth_provider_tokens' },
      schema, { required: Boolean(oid) || options.required, visibleSchema: options.visibleSchema,
        missing: options.recordedSchema ? !oid : undefined }, options.candidates);
    // A new declared table needs a qualified mapping to override the current schema.
    if (!oid && options.required && !options.recordedSchema && !qualified) {
      if (!relation.creation_schema) throw new Error(unresolvedSchema);
      schema = relation.creation_schema;
    }
  }
  const target = `${schema}.${name}`;
  if (oid && (relation.relkind !== 'r' || !['p', 'u'].includes(relation.relpersistence) || relation.inherits)) {
    throw new Error(`Cannot verify AuthFn marker on ${target}: expected a persistent ordinary table without inheritance.`);
  }

  const [table] = oid ? await introspectPostgres(db, schema, { resolvedTable: name }) : [];
  if (table && (!table.columns.length || (attnum != null) !== table.columns.some((c) => c.columnName === marker))) {
    throw new Error(`Cannot read the AuthFn marker definition on ${target}. Check catalog visibility and retry.`);
  }

  // Use attribute numbers and catalog dependencies, since SQL literals may contain the marker name.
  // PostgreSQL 14 can omit generated-expression column references from pg_depend.
  // Read the serialized Var's attribute number as well, including whole-row Vars (0).
  const dependencies = oid ? (await postgresQuery(db, `
    WITH marker_ref AS (SELECT ':varattno (0' || COALESCE('|' || $2::pg_catalog.int2::pg_catalog.text, '') || ') ' AS pattern)
    SELECT 'index' AS kind, c.relname::pg_catalog.text AS name
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = $1::pg_catalog.oid AND (
      i.indexprs IS NOT NULL OR NOT i.indisvalid OR $2::pg_catalog.int2 = ANY(i.indkey)
      OR i.indpred::pg_catalog.text ~ (SELECT pattern FROM marker_ref)
      OR EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND d.objid = i.indexrelid AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND d.refobjid = i.indrelid AND d.refobjsubid = $2::pg_catalog.int2))
    UNION ALL
    SELECT 'generated column', a.attname::pg_catalog.text
    FROM pg_catalog.pg_attrdef f JOIN pg_catalog.pg_attribute a ON a.attrelid = f.adrelid AND a.attnum = f.adnum
    WHERE f.adrelid = $1::pg_catalog.oid AND a.attgenerated <> '' AND (f.adbin::pg_catalog.text ~ (SELECT pattern FROM marker_ref)
      OR EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
        AND d.objid = f.oid AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND d.refobjid = f.adrelid AND d.refobjsubid = $2::pg_catalog.int2))
    UNION ALL
    SELECT 'constraint', conname::pg_catalog.text FROM pg_catalog.pg_constraint
    WHERE (conrelid = $1::pg_catalog.oid AND (NOT convalidated OR $2::pg_catalog.int2 = ANY(conkey) OR conbin::pg_catalog.text ~ (SELECT pattern FROM marker_ref)))
      OR (contype = 'f' AND confrelid = $1::pg_catalog.oid AND $2::pg_catalog.int2 = ANY(confkey))
    UNION ALL
    SELECT 'policy', polname::pg_catalog.text FROM pg_catalog.pg_policy WHERE polrelid = $1::pg_catalog.oid
    UNION ALL
    SELECT 'write rule', rulename::pg_catalog.text FROM pg_catalog.pg_rewrite
    WHERE ev_class = $1::pg_catalog.oid AND ev_type <> '1' AND ev_enabled <> 'D'
    UNION ALL
    SELECT 'trigger', tgname::pg_catalog.text FROM pg_catalog.pg_trigger
    WHERE tgrelid = $1::pg_catalog.oid AND NOT tgisinternal AND tgenabled <> 'D'
  `, [oid, attnum ?? null])).rows : [];
  if (relation.row_security) dependencies.push({ kind: 'row-level security on', name: target });

  const objects = await introspectPostgresSchemaObjects(db, schema, indexNames);
  return { schema, encoding, identifierLimit: identifier_limit, table, dependencies, objects };
}

/** Tables and indexes share a relation namespace. Tables also create a row type. */
export async function introspectPostgresSchemaObjects(db: any, schema: string, names: string[]): Promise<PostgresSchemaObject[]> {
  if (!names.length) return [];
  const { rows } = await postgresQuery(db, `
    SELECT c.relname::pg_catalog.text AS name, ${postgresRelationKind} AS kind,
      owner.relname::pg_catalog.text AS owner_table, con.conname::pg_catalog.text AS constraint_name,
      con.contype::pg_catalog.text AS constraint_type, con.conrelid::pg_catalog.regclass::pg_catalog.text AS constraint_table,
      i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR NOT i.indisvalid
        OR i.indnkeyatts <> i.indnatts OR am.amname <> 'btree' OR EXISTS (
        SELECT FROM pg_catalog.generate_subscripts(i.indkey, 1) AS k
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[k]
        LEFT JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[k]
        WHERE i.indoption[k] <> 0 OR a.attcollation IS DISTINCT FROM i.indcollation[k] OR NOT op.opcdefault
      ) AS complex_index, i.indisreplident AS replica_identity,
      COALESCE((pg_catalog.to_jsonb(i)->>'indnullsnotdistinct')::pg_catalog.bool, false) AS nulls_not_distinct,
      CASE WHEN parent.oid IS NOT NULL
        THEN pg_catalog.format('%I.%I', parent_ns.nspname, parent.relname) END AS parent_index,
      false AS type_only
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
    LEFT JOIN pg_catalog.pg_class owner ON owner.oid = i.indrelid
    LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam
    LEFT JOIN pg_catalog.pg_constraint con ON con.conindid = c.oid
    LEFT JOIN pg_catalog.pg_inherits inherited ON inherited.inhrelid = i.indexrelid
    LEFT JOIN pg_catalog.pg_class parent ON parent.oid = inherited.inhparent
    LEFT JOIN pg_catalog.pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
    WHERE n.nspname = $1 AND c.relname::pg_catalog.text = ANY($2::pg_catalog.text[])
    UNION ALL
    SELECT t.tgname::pg_catalog.text, 'trigger', c.relname::pg_catalog.text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, false
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND t.tgname::pg_catalog.text = ANY($2::pg_catalog.text[]) AND NOT t.tgisinternal
    UNION ALL
    SELECT con.conname::pg_catalog.text, 'constraint', c.relname::pg_catalog.text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, false
    FROM pg_catalog.pg_constraint con JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND con.conname::pg_catalog.text = ANY($2::pg_catalog.text[])
    UNION ALL
    SELECT t.typname::pg_catalog.text, CASE t.typtype
        WHEN 'd' THEN 'domain' WHEN 'e' THEN 'enum type' WHEN 'r' THEN 'range type'
        WHEN 'm' THEN 'multirange type' WHEN 'b' THEN 'base type' ELSE 'type' END,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, true
    FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = $1 AND t.typname::pg_catalog.text = ANY($2::pg_catalog.text[]) AND t.typrelid = 0
  `, [schema, names]);
  return rows;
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

export function foldSqliteIdentifier(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function sqliteMentionsIdentifier(sql: string, column: string): boolean {
  const tokens = (sql.match(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w$\u0080-\uFFFF]+|[^\s]/g) ?? [])
    .filter((token) => !token.startsWith('--') && !token.startsWith('/*'));
  return tokens.some((token, index) => {
    const previous = tokens[index - 1];
    if (previous?.toUpperCase() === 'CONSTRAINT' || previous?.toUpperCase() === 'INDEX') return false;
    // SQLite permits single quotes for identifiers after a table qualifier.
    const name = previous === '.' && token.startsWith("'") ? token.slice(1, -1) : token.replace(/^["`\[]|["`\]]$/g, '');
    return foldSqliteIdentifier(name) === column;
  });
}

/** Introspect SQLite database schema. */
export async function introspectSQLite(
  db: any,
  tablePrefix?: string,
  marker?: { column: string; tables: ReadonlySet<string> },
): Promise<DatabaseTable[]> {
  if (marker?.tables.size) {
    const relations = await db.all("SELECT schema, name, type FROM pragma_table_list WHERE schema <> 'main' OR type <> 'table'");
    for (const { schema, name } of relations) {
      if (marker.tables.has(foldSqliteIdentifier(name))) throw new Error(`Cannot verify AuthFn marker on SQLite relation ${schema}.${name}. Use a main database table and retry.`);
    }
  }
  // Query tables
  const tablesQuery = `
    SELECT name as table_name, sql
    FROM sqlite_master 
    WHERE type = 'table' 
      AND lower(name) NOT GLOB 'sqlite_*'
      ${tablePrefix ? `AND name LIKE ?` : ''}
    ORDER BY name
  `;
  const tables = await db.all(
    tablesQuery,
    tablePrefix ? [`${tablePrefix}%`] : []
  );

  const result: DatabaseTable[] = [];

  for (const { table_name, sql } of tables) {
    const markerColumn = marker?.tables.has(foldSqliteIdentifier(table_name)) ? marker.column : undefined;
    // Query columns using PRAGMA
    const columns = markerColumn
      ? await db.all("SELECT * FROM pragma_table_xinfo(?, 'main') WHERE hidden = 0 OR lower(name) = ?", [table_name, markerColumn])
      : await db.all(`PRAGMA table_info(${table_name})`);

    let hasMarkerDependency: boolean | undefined;
    if (markerColumn) {
      // The column declaration itself is expected. Every other identifier reference can affect a write.
      const declaration = new RegExp(`([,(]\\s*)(?:"${markerColumn}"|\\[${markerColumn}\\]|\`${markerColumn}\`|'${markerColumn}'|${markerColumn})(?=\\s+(?:TEXT|CLOB|CHAR|VARCHAR))`, 'i');
      const objects = await db.all(`SELECT type, sql FROM sqlite_schema WHERE tbl_name = ? COLLATE NOCASE
        AND (type = 'trigger' OR (type = 'index' AND sql IS NOT NULL))
        UNION ALL SELECT type, sql FROM sqlite_temp_schema WHERE tbl_name = ? COLLATE NOCASE AND type = 'trigger'`, [table_name, table_name]);
      const foreignKeys = await db.all(`SELECT 1 FROM pragma_foreign_key_list(?, 'main') WHERE lower("from") = ?`,
        [table_name, markerColumn]);
      hasMarkerDependency = typeof sql !== 'string' || sqliteMentionsIdentifier(sql.replace(declaration, '$1'), markerColumn) ||
        foreignKeys.length > 0 || objects.some((object: { type: string; sql: string | null }) => object.type === 'trigger' || !object.sql ||
          sqliteMentionsIdentifier(object.sql, markerColumn));
    }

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
      hasMarkerDependency,
      columns: columns.map((c: any) => ({
        dialect: 'sqlite' as const,
        tableName: table_name,
        columnName: c.name,
        dataType: c.type,
        isNullable: c.notnull === 0,
        defaultValue: c.dflt_value,
        isPrimaryKey: c.pk > 0,
        isGenerated: c.hidden > 1,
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

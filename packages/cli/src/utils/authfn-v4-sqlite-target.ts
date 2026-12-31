import type { TableSchema } from '@superfunctions/db';
import type { AdapterConfig } from '../index.js';
import {
  drizzleRegistryKey, drizzleRegistryModel, drizzleTableIdentifiers,
  SCHEMA_VERSIONS_MODEL, sqlitePhysicalModel, type SQLitePhysicalModel,
} from './adapter-helper.js';
import { OAUTH_MARKER_COLUMN, OAUTH_TOKEN_MODEL } from './authfn-marker-schema.js';
import { resolvePhysicalTableName } from './schema-diff.js';

export interface SQLiteLocation { schema: string; name: string; exists: boolean }

/** The persistent SQLite objects an AuthFn upgrade of one namespace would change. */
export interface SQLiteAuthFnTarget {
  namespace: string;
  /** The AuthFn schema version recorded in the physical tracker; 0 for a fresh install. */
  version: number;
  token?: SQLiteLocation & { marker: string };
  tracker: SQLiteLocation & { namespace: string; version: string; timestamp?: string };
}

interface SQLiteLibrary {
  namespace: string; version: number; tables: ReadonlyArray<Pick<TableSchema, 'modelName'> & Partial<Pick<TableSchema, 'fields'>>>;
}
type Relation = { schema: string; name: string; type: string };
const AUTHFN_MARKER_VERSION = 4;

/** SQLite compares identifiers case-insensitively for ASCII letters only. */
export const foldSQLite = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

/**
 * Two namespaces with the same key can select the same tracker row. SQLite's NOCASE folds ASCII letters, RTRIM
 * ignores trailing spaces and numeric affinity compares numbers; the key matches whatever any of them would match.
 * Only decimal literals convert under numeric affinity; words such as Infinity, hex and binary stay text.
 */
export function trackerRowKey(namespace: string): string {
  const text = namespace.trim();
  return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text) ? `number:${Number(text)}` : foldSQLite(namespace).trimEnd();
}

export function sqliteQuery(db: any) {
  return async (sql: string, params: unknown[] = []): Promise<any[]> => {
    if (typeof db?.$queryRawUnsafe === 'function') return db.$queryRawUnsafe(sql, ...params);
    if (typeof db?.prepare === 'function') return db.prepare(sql).all(...params);
    return db.all(sql, params);
  };
}

function invalidDrizzleIdentifier(config: AdapterConfig['drizzle']): string | undefined {
  const tracker = drizzleTableIdentifiers(config?.schemaVersionsTable);
  const token = drizzleTableIdentifiers(drizzleRegistryModel(config, OAUTH_TOKEN_MODEL));
  const identifiers = {
    'token table': token.table,
    'retirement marker column': token.columns?.placementRetiredIndexId?.name,
    [`${OAUTH_MARKER_COLUMN} column`]: token.columns?.[OAUTH_MARKER_COLUMN]?.name,
    'schema version tracker table': tracker.table,
    'tracker namespace column': tracker.columns?.namespace?.name,
    'tracker version column': tracker.columns?.version?.name,
    'tracker timestamp column': (tracker.columns?.appliedAt ?? tracker.columns?.updatedAt ?? tracker.columns?.updated_at)?.name,
  };
  for (const [label, name] of Object.entries(identifiers)) {
    if (typeof name === 'string' && (name.includes('"') || name.includes('\0'))) {
      return `the Drizzle ${label} ${JSON.stringify(name)} contains a double quote or NUL`;
    }
  }
  return undefined;
}

function isMissingDrizzleTracker(error: Error, table: string): boolean {
  // Drizzle can wrap the SQLite driver error in a query error.
  return [error, error.cause].some((cause) => cause instanceof Error && 'code' in cause &&
    (cause.code === 'SQLITE_ERROR' || cause.code === 'ERR_SQLITE_ERROR') && cause.message === `no such table: ${table}`);
}

/**
 * Resolve, from the live catalog, the persistent token table, retirement marker column and
 * schema-version tracker the runtime adapter uses for an AuthFn namespace, and read the
 * physical schema version. Throws when any of them cannot be resolved exactly, or when a
 * namespace with no recorded version already has a table the runtime adapter would use.
 */
export async function resolveSQLiteAuthFnTarget(
  connection: unknown, adapter: AdapterConfig, library: SQLiteLibrary, adapterVersion: number | Error,
): Promise<SQLiteAuthFnTarget> {
  const refuse = (reason: string): never => {
    throw new Error(`Cannot resolve the SQLite AuthFn upgrade target for ${library.namespace}: ${reason}.`);
  };
  if (adapter.type === 'drizzle') {
    const invalid = invalidDrizzleIdentifier(adapter.drizzle);
    if (invalid) refuse(invalid);
  }
  const mapping = (model: string, options?: Parameters<typeof sqlitePhysicalModel>[2]): SQLitePhysicalModel | undefined => {
    try {
      return sqlitePhysicalModel(adapter, model, options);
    } catch (error) {
      return refuse((error as Error).message.replace(/^Cannot resolve /, 'cannot resolve ').replace(/\.$/, ''));
    }
  };

  const drizzleTracker = adapter.type === 'drizzle' ? adapter.drizzle?.schemaVersionsTable : undefined;
  const trackerModel = mapping(SCHEMA_VERSIONS_MODEL, { tracker: true });
  const trackerDefinition = drizzleTableIdentifiers(drizzleTracker).columns;
  const drizzleVersion = trackerDefinition?.version;
  if (drizzleVersion && drizzleVersion.dataType !== 'number') {
    refuse(`the Drizzle tracker version column ${drizzleVersion.name} must decode to a number (configured as ${drizzleVersion.dataType})`);
  }
  const qualifier = adapter.type === 'prisma' ? 'main' : undefined;
  const [trackerDatabase, trackerTable] = adapter.type === 'kysely'
    ? kyselyTable(adapter.kysely?.schemaVersionsTable ?? SCHEMA_VERSIONS_MODEL) : [qualifier, trackerModel?.table ?? SCHEMA_VERSIONS_MODEL];
  const missingTracker = adapterVersion instanceof Error ? adapterVersion : undefined;
  if (missingTracker && (adapter.type !== 'drizzle' || !trackerModel || !isMissingDrizzleTracker(missingTracker, trackerTable))) {
    throw missingTracker;
  }

  const query = sqliteQuery(connection);
  const databases: Array<{ seq: number; name: string; file: string }> = await query('PRAGMA database_list');
  const order = ['temp', 'main', ...databases.filter(({ seq }) => Number(seq) > 1)
    .sort((a, b) => Number(a.seq) - Number(b.seq)).map(({ name }) => name)];
  // Statement pragmas cannot be shadowed by a table named like a table-valued pragma function.
  const relations: Relation[] = await query('PRAGMA table_list');
  // Name resolution as SQLite does it: TEMP first, then main, then attached databases in order.
  // A qualified reference (Prisma always uses main) is not shadowed by TEMP.
  const resolve = (label: string, name: string, schema?: string): SQLiteLocation => {
    const matches = relations.filter((relation) => foldSQLite(relation.name) === foldSQLite(name));
    const requested = schema === undefined ? undefined : order.find((entry) => foldSQLite(entry) === foldSQLite(schema));
    // A reference to a database that is not attached can never be read, by the adapter or here.
    if (schema !== undefined && requested === undefined) refuse(`the ${label} ${schema}.${name} is in database ${schema}, which is not attached`);
    const shadow = requested === undefined && matches.find((relation) => relation.schema === 'temp');
    if (shadow) refuse(`TEMP ${shadow.type} temp.${shadow.name} shadows the ${label} ${name}`);
    const hit = (requested === undefined ? order : [requested]).flatMap((database) => matches.filter((relation) => relation.schema === database))[0];
    if (hit && hit.type !== 'table') refuse(`the ${label} ${hit.schema}.${hit.name} is a ${hit.type}, not an ordinary table`);
    const database = hit?.schema ?? requested ?? 'main';
    const table = hit?.name ?? name;
    if (database !== 'main' && !databases.find((entry) => entry.name === database)?.file) {
      refuse(`the ${label} ${database}.${table} is not in a persistent database`);
    }
    return { schema: database, name: table, exists: hit !== undefined };
  };

  const trackerLocation = resolve('schema version tracker', trackerTable, trackerDatabase);
  const trackerColumns: Array<{ name: string; hidden: unknown }> = trackerLocation.exists
    ? await query(`PRAGMA ${quote(trackerLocation.schema)}.table_xinfo(${quote(trackerLocation.name)})`) : [];
  const declared = (column: string) => trackerColumns.find(({ name, hidden }) => foldSQLite(name) === foldSQLite(column) && Number(hidden) === 0)?.name;
  const timestamp = trackerModel?.columns.get('appliedAt') ?? trackerModel?.columns.get('updatedAt') ?? trackerModel?.columns.get('updated_at') ??
    ['updated_at', 'appliedAt'].find((column) => trackerColumns.some(({ name }) => name === column));
  const tracker = {
    ...trackerLocation,
    namespace: trackerModel?.columns.get('namespace') ?? 'namespace',
    version: trackerModel?.columns.get('version') ?? 'version',
    ...(timestamp ? { timestamp } : {}),
  };

  if (missingTracker) {
    if (tracker.exists) throw missingTracker;
    if (!trackerDefinition?.namespace || !drizzleVersion) {
      refuse(`the Drizzle tracker ${tracker.name} must declare namespace and version fields`);
    }
    const timestampField = ['appliedAt', 'updatedAt', 'updated_at'].find((field) => trackerDefinition?.[field]);
    if (timestampField && trackerModel?.inferred?.has(timestampField)) {
      refuse(`pass the SQL name for the Drizzle tracker column ${timestampField} as the first argument to its column builder`);
    }
    const table = `${quote(tracker.schema)}.${quote(tracker.name)}`;
    const columns = [tracker.namespace, tracker.version, tracker.timestamp ?? 'updated_at'].map(quote);
    if (new Set(columns.map(foldSQLite)).size !== columns.length) refuse(`the Drizzle tracker ${table} must map its namespace, version and timestamp to distinct columns`);
    throw new Error(`The configured SQLite schema version tracker ${table} does not exist. Create it before generating migrations.\n` +
      `CREATE TABLE ${table} (${columns[0]} TEXT PRIMARY KEY, ${columns[1]} INTEGER NOT NULL, ${columns[2]} TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`,
    { cause: missingTracker });
  }

  let version = 0;
  if (tracker.exists) {
    // An undeclared name such as rowid would read SQLite's implicit row ID instead of a stored version.
    const missing = [tracker.namespace, tracker.version].find((column) => !declared(column));
    if (missing) refuse(`the schema version tracker ${tracker.schema}.${tracker.name} has no declared column ${missing}`);
    let rows: Array<{ version: unknown; storage_class: string }> = [];
    try {
      const column = quote(tracker.version);
      rows = await query(`SELECT ${column} AS version, typeof(${column}) AS storage_class FROM ${quote(tracker.schema)}.${quote(tracker.name)} WHERE ${quote(tracker.namespace)} = ?`, [library.namespace]);
    } catch (error) {
      refuse(`cannot read the schema version tracker ${tracker.schema}.${tracker.name} (${(error as Error).message})`);
    }
    if (rows.length > 1) refuse(`the schema version tracker ${tracker.schema}.${tracker.name} has ${rows.length} rows for the namespace`);
    const stored = rows[0]?.version;
    version = rows.length ? Number(stored) : 0;
    // Only an INTEGER value is a version: Number() would also turn a NULL, text or BLOB into one.
    // A row at 0, as a reverted fresh install leaves it, means not installed.
    if (rows.length && (rows[0].storage_class !== 'integer' || (typeof stored !== 'number' && typeof stored !== 'bigint') || !Number.isSafeInteger(version) || version < 0)) {
      refuse(`the schema version tracker ${tracker.schema}.${tracker.name} records an invalid version (${String(stored)}) with SQLite storage class ${rows[0].storage_class}`);
    }
  }
  if (version !== Number(adapterVersion)) {
    refuse(`the schema version tracker ${tracker.schema}.${tracker.name} records v${version}, but the adapter reads v${adapterVersion}. ` +
      'Configure the adapter to use the tracker that holds the AuthFn version');
  }
  // Only an upgrade that crosses v4 needs the token table; later upgrades plan as before.
  if (version >= library.version || version >= AUTHFN_MARKER_VERSION) return { namespace: library.namespace, version, tracker };

  if (version === 0) {
    // Not installed according to the tracker. A model with no mapping has no table the runtime could
    // use; for the others only the exact runtime key counts, never one that merely looks similar.
    for (const { modelName, fields } of library.tables) {
      const delegate = adapter.prisma?.modelMap?.[modelName];
      // A mapped delegate the client does not have yet is undefined at runtime too.
      if (adapter.type === 'prisma' && (!delegate || !adapter.prisma?.prisma?.[delegate])) continue;
      const model = mapping(modelName, { exactKey: true });
      const table = model && resolve(`${modelName} table`, model.table, qualifier);
      if (!table?.exists) {
        if (drizzleTracker && tracker.exists && model) {
          const planned = resolvePhysicalTableName(library.namespace, modelName);
          if (foldSQLite(model.table) !== foldSQLite(planned)) {
            refuse(`the Drizzle registry maps ${modelName} to table ${model.table}, but the migration would create ${planned}`);
          }
          for (const [field, schema] of Object.entries(fields ?? {})) {
            if (model.inferred?.has(field)) {
              refuse(`pass the SQL name for the Drizzle column ${modelName}.${field} as the first argument to its column builder`);
            }
            const expected = schema.fieldName ?? field;
            const mapped = model.columns.get(field);
            if (mapped !== undefined && foldSQLite(mapped) !== foldSQLite(expected)) {
              refuse(`the Drizzle registry maps ${modelName}.${field} to column ${mapped}, but the migration would create ${expected}`);
            }
          }
        }
        continue;
      }
      const setting = adapter.type === 'prisma' ? 'adapter.prisma.modelMap'
        : 'adapter.drizzle.schema and adapter.drizzle.namespace';
      throw new Error(`Cannot plan a fresh SQLite AuthFn install for ${library.namespace}: the ${modelName} table ` +
        `${table.schema}.${table.name} already exists, but the schema version tracker ${tracker.schema}.${tracker.name} records no installed version. ` +
        `Set adapter.${adapter.type}.schemaVersionsTable to the tracker that holds the AuthFn version, or, if the runtime adapter does not use this table, ` +
        `make ${setting} match the runtime adapter.`);
    }
    return { namespace: library.namespace, version, tracker };
  }

  const tokenModel = mapping(OAUTH_TOKEN_MODEL);
  if (!tokenModel) {
    const source = adapter.type === 'drizzle'
      ? adapter.drizzle?.schema ? `the Drizzle registry (adapter.drizzle.schema) has no ${drizzleRegistryKey(adapter.drizzle, OAUTH_TOKEN_MODEL)} key` : 'adapter.drizzle.schema is not configured'
      : adapter.type === 'prisma' ? `adapter.prisma.modelMap has no ${OAUTH_TOKEN_MODEL} delegate`
        : 'the Kysely CLI config has no model-to-table mapping';
    refuse(`missing physical mapping for ${OAUTH_TOKEN_MODEL}: ${source}`);
  }
  const inferred = ['placementRetiredIndexId', OAUTH_MARKER_COLUMN].find((key) => tokenModel?.inferred?.has(key));
  if (inferred) refuse(`the Drizzle column ${inferred} of ${OAUTH_TOKEN_MODEL} infers its name from the key; give it an explicit column name`);
  const marker = tokenModel?.columns.get('placementRetiredIndexId') ?? tokenModel?.columns.get(OAUTH_MARKER_COLUMN)
    ?? (adapter.type === 'prisma' ? refuse(`the Prisma model for ${OAUTH_TOKEN_MODEL} has no retirement marker field`) : OAUTH_MARKER_COLUMN);
  const token = resolve('token table', tokenModel!.table, qualifier);
  return { namespace: library.namespace, version, token: { ...token, marker }, tracker };
}

/** Split a Kysely table reference as Kysely's parseAliasedTable and parseTable do. */
function kyselyTable(reference: string): [string | undefined, string] {
  const table = reference.includes(' as ') ? reference.split(' as ')[0].trim() : reference;
  if (!table.includes('.')) return [undefined, table];
  const [schema, name] = table.split('.').map((part) => part.trim());
  return [schema, name];
}

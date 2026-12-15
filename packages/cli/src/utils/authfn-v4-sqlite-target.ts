import type { AdapterConfig } from '../index.js';
import { SCHEMA_VERSIONS_MODEL, sqlitePhysicalModel, type SQLitePhysicalModel } from './adapter-helper.js';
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

interface SQLiteLibrary { namespace: string; version: number; tables: Array<{ modelName: string }> }
type Relation = { schema: string; name: string; type: string };

/** SQLite compares identifiers case-insensitively for ASCII letters only. */
export const foldSQLite = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

export function sqliteQuery(db: any) {
  return async (sql: string, params: unknown[] = []): Promise<any[]> => {
    if (typeof db?.$queryRawUnsafe === 'function') return db.$queryRawUnsafe(sql, ...params);
    if (typeof db?.prepare === 'function') return db.prepare(sql).all(...params);
    return db.all(sql, params);
  };
}

/**
 * Resolve, from the live catalog, the persistent token table, retirement marker column and
 * schema-version tracker the runtime adapter uses for an AuthFn namespace, and read the
 * physical schema version. Throws when any of them cannot be resolved exactly.
 */
export async function resolveSQLiteAuthFnTarget(
  connection: unknown, adapter: AdapterConfig, library: SQLiteLibrary, adapterVersion: number,
): Promise<SQLiteAuthFnTarget> {
  const query = sqliteQuery(connection);
  const databases: Array<{ seq: number; name: string; file: string }> = await query('SELECT seq, name, file FROM pragma_database_list');
  const order = ['temp', 'main', ...databases.filter(({ seq }) => Number(seq) > 1)
    .sort((a, b) => Number(a.seq) - Number(b.seq)).map(({ name }) => name)];
  const relations: Relation[] = await query('SELECT schema, name, type FROM pragma_table_list');
  const refuse = (reason: string): never => {
    throw new Error(`Cannot resolve the SQLite AuthFn upgrade target for ${library.namespace}: ${reason}.`);
  };
  // Name resolution as SQLite does it: TEMP first, then main, then attached databases in order.
  const resolve = (label: string, name: string, schema?: string): SQLiteLocation => {
    const matches = relations.filter((relation) => foldSQLite(relation.name) === foldSQLite(name));
    const requested = schema === undefined ? undefined : order.find((entry) => foldSQLite(entry) === foldSQLite(schema)) ?? schema;
    const shadow = matches.find((relation) => relation.schema === 'temp');
    if (shadow) refuse(`TEMP ${shadow.type} temp.${shadow.name} shadows the ${label} ${name}`);
    const hit = (requested ? [requested] : order).flatMap((database) => matches.filter((relation) => relation.schema === database))[0];
    if (!hit) return { schema: requested ?? 'main', name, exists: false };
    if (hit.type !== 'table') refuse(`the ${label} ${hit.schema}.${hit.name} is a ${hit.type}, not an ordinary table`);
    if (hit.schema !== 'main' && !databases.find((database) => database.name === hit.schema)?.file) {
      refuse(`the ${label} ${hit.schema}.${hit.name} is not in a persistent database`);
    }
    return { schema: hit.schema, name: hit.name, exists: true };
  };
  const mapping = (model: string): SQLitePhysicalModel | undefined => {
    try {
      return sqlitePhysicalModel(adapter, model);
    } catch (error) {
      return refuse((error as Error).message.replace(/^Cannot resolve /, 'cannot resolve ').replace(/\.$/, ''));
    }
  };

  const trackerModel = mapping(SCHEMA_VERSIONS_MODEL);
  const kyselyTracker = adapter.type === 'kysely' ? adapter.kysely?.schemaVersionsTable ?? SCHEMA_VERSIONS_MODEL : undefined;
  const [trackerDatabase, trackerTable] = kyselyTracker?.includes('.') ? kyselyTracker.split('.') : [undefined, kyselyTracker];
  const trackerLocation = resolve('schema version tracker', trackerModel?.table ?? trackerTable ?? SCHEMA_VERSIONS_MODEL, trackerDatabase);
  const trackerColumns: Array<{ name: string }> = trackerLocation.exists
    ? await query('SELECT name FROM pragma_table_xinfo(?, ?)', [trackerLocation.name, trackerLocation.schema]) : [];
  const timestamp = trackerModel?.columns.get('appliedAt') ?? trackerModel?.columns.get('updated_at') ??
    ['updated_at', 'appliedAt'].find((column) => trackerColumns.some(({ name }) => name === column));
  const tracker = {
    ...trackerLocation,
    namespace: trackerModel?.columns.get('namespace') ?? 'namespace',
    version: trackerModel?.columns.get('version') ?? 'version',
    ...(timestamp ? { timestamp } : {}),
  };

  let version = 0;
  if (tracker.exists) {
    let rows: Array<{ version: unknown }> = [];
    try {
      rows = await query(`SELECT ${quote(tracker.version)} AS version FROM ${quote(tracker.schema)}.${quote(tracker.name)} WHERE ${quote(tracker.namespace)} = ?`, [library.namespace]);
    } catch (error) {
      refuse(`cannot read the schema version tracker ${tracker.schema}.${tracker.name} (${(error as Error).message})`);
    }
    if (rows.length > 1) refuse(`the schema version tracker ${tracker.schema}.${tracker.name} has ${rows.length} rows for the namespace`);
    version = rows.length ? Number(rows[0].version) : 0;
    if (!Number.isSafeInteger(version) || version < 0) {
      refuse(`the schema version tracker ${tracker.schema}.${tracker.name} records an invalid version (${String(rows[0].version)})`);
    }
  }
  if (version !== Number(adapterVersion)) {
    refuse(`the schema version tracker ${tracker.schema}.${tracker.name} records v${version}, but the adapter reads v${adapterVersion}. ` +
      'Configure the adapter to use the tracker that holds the AuthFn version');
  }
  if (version >= library.version) return { namespace: library.namespace, version, tracker };

  if (version === 0) {
    // A fresh install has neither a tracker row nor any AuthFn table under either name.
    const existing = library.tables.flatMap(({ modelName }) => {
      let mapped: string | undefined;
      try {
        mapped = sqlitePhysicalModel(adapter, modelName)?.table;
      } catch {
        mapped = undefined;
      }
      return [resolvePhysicalTableName(library.namespace, modelName), ...(mapped ? [mapped] : [])];
    }).find((name) => relations.some((relation) => foldSQLite(relation.name) === foldSQLite(name)));
    if (existing) {
      refuse(`the schema version tracker ${tracker.schema}.${tracker.name} has no row for the namespace, but table ${existing} exists. ` +
        'Record the installed AuthFn version in the tracker before upgrading');
    }
    return { namespace: library.namespace, version, tracker };
  }

  const tokenModel = mapping(OAUTH_TOKEN_MODEL);
  if (!tokenModel) {
    const source = adapter.type === 'drizzle'
      ? adapter.drizzle?.schema ? `the Drizzle registry (adapter.drizzle.schema) has no ${OAUTH_TOKEN_MODEL} key` : 'adapter.drizzle.schema is not configured'
      : adapter.type === 'prisma' ? `adapter.prisma.modelMap has no ${OAUTH_TOKEN_MODEL} delegate` : undefined;
    if (source) refuse(`missing physical mapping for ${OAUTH_TOKEN_MODEL}: ${source}`);
  }
  const marker = tokenModel?.columns.get('placementRetiredIndexId') ?? tokenModel?.columns.get(OAUTH_MARKER_COLUMN)
    ?? (adapter.type === 'prisma' ? refuse(`the Prisma model for ${OAUTH_TOKEN_MODEL} has no retirement marker field`) : OAUTH_MARKER_COLUMN);
  const token = resolve('token table', tokenModel?.table ?? resolvePhysicalTableName(library.namespace, OAUTH_TOKEN_MODEL));
  return { namespace: library.namespace, version, token: { ...token, marker }, tracker };
}

/** The verified SQLite AuthFn v4 upgrade is not available yet (AUTH-87). */
export function refuseSQLiteAuthFnUpgrade(target: SQLiteAuthFnTarget, toVersion: number): never {
  const token = target.token?.exists ? `${target.token.schema}.${target.token.name}` : 'no existing token table';
  throw new Error(`The verified SQLite AuthFn upgrade of ${target.namespace} from v${target.version} to v${toVersion} is not yet available ` +
    `(token table: ${token}; tracker: ${target.tracker.schema}.${target.tracker.name}). Keep the current schema; no migration was generated.`);
}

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
const AUTHFN_MARKER_VERSION = 4;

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
  const databases: Array<{ seq: number; name: string; file: string }> = await query('PRAGMA database_list');
  const order = ['temp', 'main', ...databases.filter(({ seq }) => Number(seq) > 1)
    .sort((a, b) => Number(a.seq) - Number(b.seq)).map(({ name }) => name)];
  // Statement pragmas cannot be shadowed by a table named like a table-valued pragma function.
  const relations: Relation[] = await query('PRAGMA table_list');
  const refuse = (reason: string): never => {
    throw new Error(`Cannot resolve the SQLite AuthFn upgrade target for ${library.namespace}: ${reason}.`);
  };
  // Name resolution as SQLite does it: TEMP first, then main, then attached databases in order.
  // A qualified reference (Prisma always uses main) is not shadowed by TEMP.
  const resolve = (label: string, name: string, schema?: string): SQLiteLocation => {
    const matches = relations.filter((relation) => foldSQLite(relation.name) === foldSQLite(name));
    const requested = schema === undefined ? undefined : order.find((entry) => foldSQLite(entry) === foldSQLite(schema)) ?? schema;
    const shadow = requested === undefined && matches.find((relation) => relation.schema === 'temp');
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
  const qualifier = adapter.type === 'prisma' ? 'main' : undefined;
  const [trackerDatabase, trackerTable] = adapter.type === 'kysely'
    ? kyselyTable(adapter.kysely?.schemaVersionsTable ?? SCHEMA_VERSIONS_MODEL) : [qualifier, trackerModel?.table ?? SCHEMA_VERSIONS_MODEL];
  const trackerLocation = resolve('schema version tracker', trackerTable, trackerDatabase);
  const trackerColumns: Array<{ name: string; hidden: unknown }> = trackerLocation.exists
    ? await query(`PRAGMA ${quote(trackerLocation.schema)}.table_xinfo(${quote(trackerLocation.name)})`) : [];
  const declared = (column: string) => trackerColumns.find(({ name, hidden }) => foldSQLite(name) === foldSQLite(column) && Number(hidden) === 0)?.name;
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
    // An undeclared name such as rowid would read SQLite's implicit row ID instead of a stored version.
    const missing = [tracker.namespace, tracker.version].find((column) => !declared(column));
    if (missing) refuse(`the schema version tracker ${tracker.schema}.${tracker.name} has no declared column ${missing}`);
    let rows: Array<{ version: unknown }> = [];
    try {
      rows = await query(`SELECT ${quote(tracker.version)} AS version FROM ${quote(tracker.schema)}.${quote(tracker.name)} WHERE ${quote(tracker.namespace)} = ?`, [library.namespace]);
    } catch (error) {
      refuse(`cannot read the schema version tracker ${tracker.schema}.${tracker.name} (${(error as Error).message})`);
    }
    if (rows.length > 1) refuse(`the schema version tracker ${tracker.schema}.${tracker.name} has ${rows.length} rows for the namespace`);
    const stored = rows[0]?.version;
    version = rows.length ? Number(stored) : 0;
    // Only an INTEGER value is a version: Number() would also turn a NULL, text or BLOB into one.
    if (rows.length && ((typeof stored !== 'number' && typeof stored !== 'bigint') || !Number.isSafeInteger(version) || version < 1)) {
      refuse(`the schema version tracker ${tracker.schema}.${tracker.name} records an invalid version (${String(rows[0].version)})`);
    }
  }
  if (version !== Number(adapterVersion)) {
    refuse(`the schema version tracker ${tracker.schema}.${tracker.name} records v${version}, but the adapter reads v${adapterVersion}. ` +
      'Configure the adapter to use the tracker that holds the AuthFn version');
  }
  // Only an upgrade that crosses v4 needs the token table; later upgrades plan as before.
  if (version >= library.version || version >= AUTHFN_MARKER_VERSION) return { namespace: library.namespace, version, tracker };

  if (version === 0) {
    // A fresh install has neither a tracker row nor any table the runtime adapter would use for AuthFn.
    const existing = authFnTableNames(adapter, library, mapping).find(({ name, schema }) => relations.some((relation) =>
      foldSQLite(relation.name) === foldSQLite(name) && (schema === undefined || relation.schema === schema)));
    if (existing) {
      refuse(`the schema version tracker ${tracker.schema}.${tracker.name} has no row for the namespace, but AuthFn table ${existing.name} exists. ` +
        'Configure the adapter with the tracker that records this AuthFn install, or, if the table belongs to the app, ' +
        'give AuthFn its own namespaced registry key, and retry');
    }
    return { namespace: library.namespace, version, tracker };
  }

  const tokenModel = mapping(OAUTH_TOKEN_MODEL);
  if (!tokenModel) {
    const source = adapter.type === 'drizzle'
      ? adapter.drizzle?.schema ? `the Drizzle registry (adapter.drizzle.schema) has no ${OAUTH_TOKEN_MODEL} key` : 'adapter.drizzle.schema is not configured'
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

/** Whether a registry key is the runtime's namespaced key, `[prefix, namespace, model].join(separator)`, for a model. */
function isNamespacedKey(key: string, model: string, namespaces: string[]): boolean {
  return [model, model + 's', model + 'es'].some((name) => {
    if (key === name || !key.endsWith(name)) return false;
    const head = key.slice(0, -name.length);
    const separator = /[^A-Za-z0-9]+$/.exec(head)?.[0];
    const owner = separator && head.slice(0, -separator.length);
    return owner !== undefined && owner !== '' &&
      namespaces.some((namespace) => owner === namespace || owner.endsWith(separator + namespace));
  });
}

/**
 * Tables that would show an existing AuthFn install: the conventional names, every Prisma
 * delegate the adapter maps for AuthFn, and for each model the Drizzle keys the runtime
 * would use: its namespaced keys when the registry has any, otherwise its plain key.
 */
function authFnTableNames(
  adapter: AdapterConfig, library: SQLiteLibrary, mapping: (model: string) => SQLitePhysicalModel | undefined,
): Array<{ name: string; schema?: string }> {
  const models = [...new Set([...library.tables.map(({ modelName }) => modelName), OAUTH_TOKEN_MODEL])];
  // Prisma qualifies every table with main.
  const schema = adapter.type === 'prisma' ? 'main' : undefined;
  const names: Array<{ name: string; schema?: string }> = models.map((model) => ({ name: resolvePhysicalTableName(library.namespace, model), schema }));
  if (adapter.type === 'prisma') {
    for (const model of models) {
      const mapped = mapping(model);
      if (mapped) names.push({ name: mapped.table, schema });
    }
  }
  const registry = adapter.type === 'drizzle' ? adapter.drizzle?.schema ?? {} : {};
  for (const model of models) {
    const namespaced = Object.keys(registry).filter((key) => isNamespacedKey(key, model, [library.namespace, 'default']));
    const keys = namespaced.length ? namespaced : Object.hasOwn(registry, model) ? [model] : [];
    for (const key of keys) {
      const table = registry[key]?.[Symbol.for('drizzle:Name')];
      if (typeof table === 'string') names.push({ name: table });
    }
  }
  return names;
}

/** The verified SQLite AuthFn v4 upgrade is not available yet (AUTH-87). */
export function refuseSQLiteAuthFnUpgrade(target: SQLiteAuthFnTarget, toVersion: number): never {
  const token = target.token?.exists ? `${target.token.schema}.${target.token.name}` : 'no existing token table';
  throw new Error(`The verified SQLite AuthFn upgrade of ${target.namespace} from v${target.version} to v${toVersion} is not yet available ` +
    `(token table: ${token}; tracker: ${target.tracker.schema}.${target.tracker.name}). Keep the current schema; no migration was generated.`);
}

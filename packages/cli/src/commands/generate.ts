/**
 * Generate command - create migration files from schema diffs
 */

import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { loadConfig } from '../utils/config.js';
import {
  createAdapterFromConfig,
  getRawConnection,
  type AdapterConnection,
} from '../utils/adapter-helper.js';
import {
  diffTables,
  createMigrationPlan,
  indexPhysicalTables,
  resolvePhysicalTableName,
  type MigrationPlan,
} from '../utils/schema-diff.js';
import {
  generateDrizzleMigration,
  generatePrismaMigration,
  generateKyselyMigration,
  postgresConstraintIndexName,
  type Dialect,
} from '../utils/generators.js';
import {
  introspectPostgres,
  introspectPostgresMarker,
  introspectPostgresMigrationTables,
  introspectPostgresSchemaObjects,
  resolvePostgresMigrationTarget,
  resolvePostgresVersionTracker,
  postgresBatchTable,
  postgresHistoryReceiptTable,
  postgresSchemaVersion,
  assertPostgresTrackerVersion,
  assertPostgresHistoryReceiptTarget,
  readPostgresMigrationBatch,
  readPostgresTrackedVersion,
  introspectMySQL,
  mysqlConnectionDatabase,
  introspectSQLite,
  type DatabaseTable,
  type PostgresMigrationTable,
  type PostgresMigrationBatch,
  type PostgresVersionTracker,
} from '../utils/introspection.js';
import { parseLibraryInitializations, type ParsedLibraryInit } from '../utils/parse-library-init.js';
import { getSuperfunctionsRegistry, discoverSuperfunctionsPackages } from '../utils/discover-packages.js';
import { autoDiscoverLibraryFiles, toRelativePaths } from '../utils/auto-discover.js';
import { preflightAuthFnV4MySqlUpgrade } from '../utils/authfn-v4-mysql-refusal.js';
import { resolveSQLiteAuthFnTarget, type SQLiteAuthFnTarget } from '../utils/authfn-v4-sqlite-target.js';
import { assertSQLiteFreshAuthFnClaims, assertSQLiteVerifiedSiblings, planSQLiteAuthFnUpgrade } from '../utils/authfn-v4-sqlite-marker.js';
import {
  assertPostgresAuthFnMarker, assertPostgresPlanClaims, assertPostgresSingleLineIdentifiers, OAUTH_MARKER_COLUMN, OAUTH_TOKEN_MODEL,
  type PlacementIndexId, type PostgresMarkerCatalog, type PostgresPlanClaim,
} from '../utils/authfn-marker-schema.js';
import type { TableSchema } from '@superfunctions/db';

interface LibrarySchema {
  libraryName?: string;
  namespace: string;
  version: number;
  tables: TableSchema[];
  unresolvedPlugins?: string[];
  placementIndexId?: PlacementIndexId;
  pluginDiscoveryError?: string;
}

const AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH = 767;
const AUTHFN_LEGACY_USER_REFERENCE_COLUMNS = new Set([
  'users.id',
  'sessions.user_id',
  'password_credentials.user_id',
  'api_keys.user_id',
  'two_factor_enrollments.user_id',
  'two_factor_challenges.user_id',
  'oauth_accounts.user_id',
  'region_profiles.user_id',
]);

const AUTHFN_V1_UNBOUNDED_MYSQL_COLUMN_LENGTHS = new Map([
  'users.id',
  'users.primary_email',
  'sessions.id',
  'sessions.user_id',
  'sessions.token_hash',
  'api_keys.id',
  'api_keys.user_id',
  'api_keys.secret_hash',
  'otp_challenges.id',
  'otp_challenges.purpose',
  'otp_challenges.email',
  'region_profiles.id',
  'region_profiles.user_id',
  'region_profiles.region_id',
  'native_handoff_codes.id',
  'native_handoff_codes.code_hash',
  'native_handoff_codes.source_session_id',
  'password_credentials.id',
  'password_credentials.user_id',
  'two_factor_enrollments.id',
  'two_factor_enrollments.user_id',
  'two_factor_recovery_codes.id',
  'two_factor_recovery_codes.enrollment_id',
  'two_factor_recovery_codes.code_hash',
  'two_factor_challenges.id',
  'two_factor_challenges.user_id',
  'oauth_states.state_id',
  'oauth_states.expires_at',
  'oauth_tokens.token_id',
  'oauth_tokens.connection_id',
  'oauth_consents.consent_id',
  'oauth_consents.provider_id',
  'oauth_consents.subject_key',
  'oauth_revocation_failures.failure_id',
  'oauth_revocation_failures.provider_id',
  'oauth_revocation_failures.subject_key',
  'oauth_accounts.id',
  'oauth_accounts.user_id',
  'oauth_accounts.provider',
  'oauth_accounts.provider_account_id',
  'oauth_accounts.connection_id',
].map((column) => [
  column,
  column.endsWith('.connection_id')
    ? 768
    : AUTHFN_LEGACY_USER_REFERENCE_COLUMNS.has(column)
      ? AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
      : 255,
] as const));

function authFnV1UnboundedMySqlColumnLengths(namespace: string): ReadonlyMap<string, number> {
  return new Map(Array.from(
    AUTHFN_V1_UNBOUNDED_MYSQL_COLUMN_LENGTHS,
    ([modelColumn, length]) => {
      const separator = modelColumn.indexOf('.');
      const modelName = modelColumn.slice(0, separator);
      const columnName = modelColumn.slice(separator + 1);
      return [`${resolvePhysicalTableName(namespace, modelName)}.${columnName}`, length] as const;
    },
  ));
}

function isAuthFn(library: LibrarySchema): boolean {
  return (library.libraryName ?? library.namespace) === 'authfn';
}

function needsAuthFnMarker(library: LibrarySchema, currentVersion: number): boolean {
  return isAuthFn(library) && currentVersion < 4 && library.version >= 4;
}

function needsPostgresAuthFnMarker(dialect: string, library: LibrarySchema, currentVersion: number): boolean {
  return dialect === 'postgres' && needsAuthFnMarker(library, currentVersion);
}

function oauthTokenTable(library: LibrarySchema) {
  const name = resolvePhysicalTableName(library.namespace, OAUTH_TOKEN_MODEL);
  return { name, required: indexPhysicalTables(library.namespace, library.tables, true).get(name) };
}

function verifyPostgresBatch(batch: PostgresMigrationBatch, versions: Map<LibrarySchema, number>) {
  const matches = [...versions].filter(([lib, version]) => version < lib.version ||
    batch.members.some(({ namespace }) => namespace === lib.namespace));
  if (matches.length !== batch.members.length || !matches.some(([lib, version]) => version === lib.version) ||
    !matches.some(([lib, version]) => version < lib.version) ||
    !batch.members.every(({ namespace, fromVersion, toVersion, schemaDigest }) =>
    matches.some(([lib, version]) => lib.namespace === namespace && lib.version === toVersion &&
      schemaDigest === postgresLibrarySchemaDigest(lib) && (version === fromVersion || version === toVersion)))) {
    throw new Error(`Cannot resume PostgreSQL migration batch ${batch.id} in ${batch.schema}: ` +
      'the selected namespaces, versions or models differ. Use the original configuration and migration files.');
  }
}

function postgresLibrarySchemaDigest(lib: LibrarySchema): string {
  const schema = JSON.stringify([lib.libraryName, lib.tables, lib.placementIndexId],
    (_key, value) => typeof value === 'bigint' ? { bigint: String(value) } : value);
  return createHash('sha256').update(schema).digest('hex');
}

function postgresPlanClaims(library: LibrarySchema, diffs: ReturnType<typeof diffTables>): PostgresPlanClaim[] {
  return diffs.flatMap((diff): PostgresPlanClaim[] => {
    const claim = { table: diff.tableName, namespace: library.namespace };
    const table = diff.requiredTable;
    const constraintIndex = (column: string, primary = false): PostgresPlanClaim => ({
      ...claim, kind: 'index', constraint: true, columns: [column],
      name: postgresConstraintIndexName(diff.tableName, primary ? undefined : column, diff.postgresIdentifierLimit),
    });
    const constraints = Object.entries(table?.fields ?? {}).flatMap(([key, field]) => {
      const column = field.fieldName ?? key;
      return field.unique && (diff.action === 'create' || diff.missingColumns?.includes(column))
        ? [constraintIndex(column)] : [];
    });
    if (diff.action === 'create') {
      if (table && Object.hasOwn(table.fields, 'id')) constraints.push(constraintIndex(table.fields.id.fieldName ?? 'id', true));
      return [
        { ...claim, kind: 'table', name: diff.tableName },
        ...constraints,
        ...(table?.indexes ?? []).map(({ name, fields }) => ({
          ...claim, kind: 'index' as const, name, columns: fields.map((field) => table?.fields[field]?.fieldName ?? field),
        })),
      ];
    }
    return [
      ...constraints,
      ...(diff.missingColumns ?? []).map((name) => ({ ...claim, kind: 'column' as const, name })),
      ...(diff.missingIndexes ?? []).map(({ name, columns }) => ({ ...claim, kind: 'index' as const, name, columns })),
      ...(diff.changedIndexes ?? []).map(({ name, required }) => ({
        ...claim, kind: 'index' as const, name, replaces: true, columns: required.columns,
      })),
    ];
  });
}

type MigrationAdapter = 'drizzle' | 'prisma' | 'kysely';

interface PendingMigrationInput {
  dialect: Dialect;
  library: LibrarySchema;
  currentVersion: number;
  currentTables: DatabaseTable[];
  postgresSchema?: string;
  postgresIdentifierLimit?: number;
  postgresMarker?: PostgresMarkerCatalog;
}

function planPendingMigration(input: PendingMigrationInput): MigrationPlan | null {
  const { dialect, library, currentVersion, currentTables } = input;
  if (currentVersion >= library.version) return null;

  const preserveAuthFnV1MySqlText =
    dialect === 'mysql' &&
    (library.libraryName || library.namespace) === 'authfn' &&
    currentVersion > 0 &&
    library.version >= 2;
  const postgresSchema = input.postgresSchema ?? input.postgresMarker?.schema;
  const existingTables = postgresSchema && library.tables.length === 0 ? [] : currentTables;
  const tableDiffs = diffTables(library.tables, existingTables, library.namespace, {
    physicalTables: postgresSchema ? indexPhysicalTables(library.namespace, library.tables, true) : undefined,
    preserveUnboundedMySqlStringColumnLengths: preserveAuthFnV1MySqlText
      ? authFnV1UnboundedMySqlColumnLengths(library.namespace)
      : undefined,
  });
  if (postgresSchema) tableDiffs.forEach((diff) => {
    diff.tableSchema = postgresSchema;
    diff.postgresIdentifierLimit = input.postgresIdentifierLimit;
  });
  if (needsPostgresAuthFnMarker(dialect, library, currentVersion)) {
    const { name, required } = oauthTokenTable(library);
    if (required || input.postgresMarker?.table || currentTables.some((table) => table.name === name)) {
      const diff = tableDiffs.find((candidate) => candidate.tableName === name);
      if (!input.postgresMarker) throw new Error(`Cannot verify AuthFn marker on ${name}: missing PostgreSQL catalog metadata.`);
      assertPostgresAuthFnMarker(name, input.postgresMarker, required, diff, library.placementIndexId);
      if (diff) {
        diff.columnChanges = diff.columnChanges?.filter((change) => change.column !== OAUTH_MARKER_COLUMN);
      }
    }
  }
  return createMigrationPlan(library.namespace, currentVersion, library.version, tableDiffs);
}

function renderMigration(adapterType: MigrationAdapter, plan: MigrationPlan, tables: TableSchema[], dialect: Dialect) {
  return adapterType === 'drizzle'
    ? generateDrizzleMigration(plan, tables, dialect)
    : adapterType === 'prisma'
      ? generatePrismaMigration(plan, tables, dialect)
      : generateKyselyMigration(plan, tables, dialect);
}

export function createPendingMigration(input: PendingMigrationInput & { adapterType: MigrationAdapter }) {
  const plan = planPendingMigration(input);
  return plan && {
    tableDiffs: plan.changes,
    migrationFile: renderMigration(input.adapterType, plan, input.library.tables, input.dialect),
  };
}

/** Introspect the connection's tables; MySQL reads the connection's own database. */
export async function introspectCurrentTables(connection: AdapterConnection): Promise<DatabaseTable[]> {
  const rawConn = getRawConnection(connection);

  if (connection.dialect === 'postgres') {
    return introspectPostgres(rawConn, 'public');
  }
  if (connection.dialect === 'mysql') {
    // A pool's database option can differ from its URL, and a PrismaClient's
    // datasource from DATABASE_URL, so ask the connection.
    return introspectMySQL(rawConn, await mysqlConnectionDatabase(rawConn));
  }
  if (connection.dialect === 'sqlite') {
    return introspectSQLite(rawConn);
  }
  throw new Error(`Unsupported dialect: ${connection.dialect}`);
}

export async function generateMigrations(
  configPath: string,
  libraryFilter?: string,
  dryRun: boolean = false
): Promise<void> {
  console.log('🔨 Generating migrations...\n');

  // Load config
  const config = await loadConfig(configPath);
  if (!config) {
    console.log('❌ No config found. Create one with: superfunctions init');
    process.exitCode = 1;
    return;
  }

  const adapterType = config.adapter?.type;
  if (!adapterType) {
    console.log('❌ adapter.type is required in config');
    process.exitCode = 1;
    return;
  }

  const migrationsDir = config.migrationsDir ?? './migrations';

  console.log('✅ Config loaded');
  console.log(`   Adapter: ${adapterType}`);
  console.log(`   Migrations dir: ${migrationsDir}\n`);

  // Discover superfunctions packages
  console.log('🔍 Discovering superfunctions libraries...');
  const discoveredPackages = discoverSuperfunctionsPackages(process.cwd());

  if (discoveredPackages.length === 0) {
    console.log('⚠️  No superfunctions libraries found in node_modules');
    console.log('   Make sure libraries have "superfunctions" metadata in package.json');
    console.log('   Example:');
    console.log('   {');
    console.log('     "name": "conduct",');
    console.log('     "superfunctions": {');
    console.log('       "initFunction": "createConductBackend"');
    console.log('     }');
    console.log('   }');
  } else {
    console.log(`   ✅ Found ${discoveredPackages.length} superfunctions library(ies):`);
    for (const pkg of discoveredPackages) {
      console.log(`      - ${pkg.packageName} (${pkg.initFunction})`);
    }
  }
  console.log('');

  // Build registry from discovered packages
  const registry = getSuperfunctionsRegistry(process.cwd());

  // Determine which files to parse
  let filesToParse: string[] = [];

  if (config.libraries && config.libraries.length > 0) {
    // Use explicitly specified files
    console.log('📂 Using specified library files...');
    filesToParse = config.libraries.map(p => path.resolve(process.cwd(), p));
  } else if (config.autoDiscover) {
    // Auto-discover files
    console.log('🔍 Auto-discovering library initialization files...');
    const discoveredFiles = await autoDiscoverLibraryFiles(
      process.cwd(),
      registry,
      config.autoDiscover,
      true,
    );

    if (discoveredFiles.length === 0) {
      console.log('❌ No library initialization files found');
      console.log('   Try specifying files explicitly:');
      console.log('   libraries: ["./src/conduct.ts", "./src/auth.ts"]');
      process.exitCode = 1;
      return;
    }

    filesToParse = discoveredFiles;
    console.log(`   ✅ Found ${filesToParse.length} file(s) with initializations:`);
    const relativePaths = toRelativePaths(filesToParse, process.cwd());
    for (const relPath of relativePaths) {
      console.log(`      - ${relPath}`);
    }
  } else {
    console.log('❌ No library files specified in config');
    console.log('   Option 1: Specify files explicitly');
    console.log('   libraries: ["./src/conduct.ts", "./src/auth.ts"]');
    console.log('');
    console.log('   Option 2: Enable auto-discovery');
    console.log('   autoDiscover: true');
    process.exitCode = 1;
    return;
  }

  console.log('');

  // Parse library initialization files
  console.log('📖 Parsing library initialization files...');
  const allLibraryInits: ParsedLibraryInit[] = [];

  for (const filePath of filesToParse) {
    if (!fs.existsSync(filePath)) {
      console.log(`   ⚠️  File not found: ${filePath}`);
      continue;
    }

    try {
      const inits = parseLibraryInitializations(filePath, registry, true);
      if (inits.length > 0) {
        const displayPath = path.relative(process.cwd(), filePath);
        console.log(`   ✅ ${displayPath}: Found ${inits.length} initialization(s)`);
        allLibraryInits.push(...inits);
      }
    } catch (e: any) {
      const displayPath = path.relative(process.cwd(), filePath);
      console.log(`   ❌ ${displayPath}: Parse error - ${e.message}`);
    }
  }

  if (allLibraryInits.length === 0) {
    console.log('\n⚠️  No library initializations found');
    console.log('   Make sure your files contain calls like:');
    console.log('   - createConductBackend({ ... })');
    console.log('   - authfn({ ... })');
    console.log('   - createSendFn({ ... })');
    process.exitCode = 1;
    return;
  }

  // Filter if specified
  const libraryInitsToProcess = libraryFilter
    ? allLibraryInits.filter(init => init.libraryName === libraryFilter)
    : allLibraryInits;

  console.log(`\n📦 Found ${libraryInitsToProcess.length} library initialization(s):`);
  for (const init of libraryInitsToProcess) {
    console.log(`   - ${init.libraryName} (${init.functionName})`);
  }
  console.log('');

  // Connect to database
  let connection;
  try {
    console.log('🔌 Connecting to database...');
    connection = await createAdapterFromConfig(config);
    console.log('✅ Connected\n');
  } catch (e: any) {
    console.error('❌ Failed to connect to database:', e.message);
    console.log('\n💡 Tip: Make sure your database is running and connection details are correct');
    process.exitCode = 1;
    return;
  }

  const generate = async () => {
    // Load library configs and generate schemas
    const librarySchemas: LibrarySchema[] = [];
    let authFnConfigError: string | undefined;

    for (const init of libraryInitsToProcess) {
      try {
        console.log(`📖 Processing ${init.libraryName}...`);

        // Import library's schema generator
        const libraryPackage = await import(init.packageName);
        if (connection.dialect !== 'mysql' && (init.unresolvedConfig || init.unresolvedNamespace) &&
            libraryPackage.AUTHFN_SCHEMA_VERSION >= 4) {
          authFnConfigError = init.unresolvedConfig
            ? `Cannot resolve AuthFn config at ${init.unresolvedConfig}. Declare the config inline or with local constants.`
            : `Cannot verify AuthFn namespace (${init.unresolvedNamespace}). Use a nonempty string literal or a local constant used only to build the AuthFn config.`;
          break;
        }
        if (init.unresolvedConfig) continue;

        if (!libraryPackage.getSchema) {
          console.log(`   ⚠️  ${init.libraryName} doesn't export getSchema function`);
          console.log(`   Library must export getSchema(config) for CLI integration`);
          console.log(`   Skipping...\n`);
          continue;
        }

        // Generate schema from extracted config
        let schema;
        let pluginDiscoveryError: string | undefined;
        try {
          schema = libraryPackage.getSchema(init.config);
        } catch (e: any) {
          if (connection.dialect === 'mysql' || !init.unresolvedPlugins?.length) throw e;
          // Read the AuthFn target version even when unresolved plugin values
          // prevent discovery. This fallback schema must never be emitted.
          schema = libraryPackage.getSchema({ ...init.config, plugins: [] });
          pluginDiscoveryError = e.message;
        }

        librarySchemas.push({
          libraryName: init.libraryName,
          namespace: init.config.namespace || init.libraryName,
          version: schema.version,
          tables: schema.schemas,
          unresolvedPlugins: init.unresolvedPlugins,
          placementIndexId: init.placementIndexId,
          pluginDiscoveryError,
        });

        if (pluginDiscoveryError === undefined) {
          console.log(`   ✅ Generated schema (v${schema.version}, ${schema.schemas.length} tables)\n`);
        }
      } catch (e: any) {
        console.error(`   ❌ Error processing ${init.libraryName}:`, e.message);
        console.log(`   Skipping...\n`);
      }
    }

    if (authFnConfigError) throw new Error(authFnConfigError);
    if (librarySchemas.length === 0) {
      console.log('❌ No valid schemas generated');
      process.exitCode = 1;
      return;
    }

    // Initialize adapter
    await connection.adapter.initialize();

    // Refuse unsupported AuthFn upgrades before introspecting or planning any library.
    const preflightVersions = new Map<LibrarySchema, number>();
    const markers = new Map<LibrarySchema, PostgresMarkerCatalog>();
    const sqliteTargets = new Map<LibrarySchema, SQLiteAuthFnTarget>();
    const readPostgresVersion = async (namespace: string) => {
      const rawVersion = await connection.adapter.getSchemaVersion(namespace);
      try {
        return postgresSchemaVersion(rawVersion, namespace);
      } catch (error) {
        // Prefer the physical column diagnostic for unsupported storage types, then name the column for other values.
        const { schema, table, version } = await resolvePostgresVersionTracker(getRawConnection(connection), config.adapter);
        throw new Error(`${(error as Error).message} Check tracker column ${schema}.${table}.${version}.`);
      }
    };
    for (const lib of librarySchemas) {
      const currentVersion = await preflightAuthFnV4MySqlUpgrade( // NOSONAR S9382: Stop at the first refusal before reading later namespaces.
        connection.dialect,
        lib,
        (namespace) => connection.adapter.getSchemaVersion(namespace),
      );
      if (currentVersion !== undefined) preflightVersions.set(lib, currentVersion);

      if (needsPostgresAuthFnMarker(connection.dialect, lib, 0)) {
        const version = await readPostgresVersion(lib.namespace); // NOSONAR S9382: Read versions on the shared connection in order.
        preflightVersions.set(lib, version);
        if (version < 4 && lib.unresolvedPlugins?.length) {
          throw new Error(`Cannot resolve AuthFn plugin declarations (${lib.unresolvedPlugins.join(', ')}). ` +
            'Keep the current schema until CLI plugin schema discovery supports them (AUTH-68).');
        }
      }
      if (connection.dialect === 'sqlite' && isAuthFn(lib)) {
        // Read the version from the tracker the adapter uses, and refuse before any planning or output.
        const adapterVersion = await connection.adapter.getSchemaVersion(lib.namespace).catch((error: unknown) => {
          // Only the SQLite Drizzle resolver can confirm that a tracker read failed because the table is absent.
          if (config.adapter.type === 'drizzle' && error instanceof Error) return error;
          throw error;
        }); // NOSONAR S9382: Read versions on the shared connection in order.
        // A target below v4 needs only the fresh-install checks; its upgrades plan as before, from this version.
        if (adapterVersion instanceof Error || needsAuthFnMarker(lib, 0) || Number(adapterVersion) === 0) {
          // A fallback schema is never planned, so its tables must not stop the other libraries; its tracker is still checked.
          const library = lib.pluginDiscoveryError === undefined ? lib : { ...lib, tables: [] };
          const target = await resolveSQLiteAuthFnTarget(getRawConnection(connection), config.adapter, library, adapterVersion); // NOSONAR S9382: Read catalogs on the shared connection in order.
          preflightVersions.set(lib, target.version);
          if (target.version > 0 && needsAuthFnMarker(lib, target.version)) {
            if (lib.unresolvedPlugins?.length) {
              throw new Error(`Cannot resolve AuthFn plugin declarations (${lib.unresolvedPlugins.join(', ')}). ` +
                'Keep the current schema until CLI plugin schema discovery supports them (AUTH-68).');
            }
            sqliteTargets.set(lib, target);
          }
        } else {
          preflightVersions.set(lib, Number(adapterVersion));
        }
      }
      if (lib.pluginDiscoveryError !== undefined) {
        console.error(`   ❌ Error processing ${lib.libraryName}:`, lib.pluginDiscoveryError);
      }
    }
    const plannableLibraries = librarySchemas.filter((lib) => lib.pluginDiscoveryError === undefined);
    if (plannableLibraries.length === 0) throw new Error('No valid schemas generated');
    const namespaces = plannableLibraries.map(({ namespace }) => namespace);

    // Introspect current database schema
    console.log('🔍 Introspecting database schema...');
    const db = getRawConnection(connection);
    let postgresTarget: Awaited<ReturnType<typeof resolvePostgresMigrationTarget>> | undefined;
    const markerTables = new Set<string>();
    const plannedTables: PostgresMigrationTable[] = [];
    let appliedTables: PostgresMigrationTable[] = [];
    let tracker: PostgresVersionTracker | undefined;
    let batch: PostgresMigrationBatch | undefined;
    if (plannableLibraries.some((lib) => needsPostgresAuthFnMarker(connection.dialect, lib, 0))) {
      const tokenTargets = [];
      for (const lib of plannableLibraries) {
        const version = preflightVersions.get(lib) ?? await readPostgresVersion(lib.namespace); // NOSONAR S9382: Read the adapter's versions in order.
        preflightVersions.set(lib, version);
        const tables: PostgresMigrationTable[] = Array.from(indexPhysicalTables(lib.namespace, lib.tables, version < lib.version),
          ([name, table]) => ({ name, model: table.modelName, namespace: lib.namespace }));
        if (version >= lib.version) {
          if (needsPostgresAuthFnMarker(connection.dialect, lib, 0)) {
            const { name, required } = oauthTokenTable(lib);
            tables.push({ name, model: OAUTH_TOKEN_MODEL, namespace: lib.namespace, token: true, declared: Boolean(required) });
          }
          appliedTables.push(...tables);
          continue;
        }
        if (needsPostgresAuthFnMarker(connection.dialect, lib, version)) tokenTargets.push({ lib, ...oauthTokenTable(lib) });
        plannedTables.push(...tables);
      }
      const pendingCount = plannableLibraries.filter((lib) => (preflightVersions.get(lib) ?? lib.version) < lib.version).length;
      const selectedTracker = pendingCount > 0
        ? await resolvePostgresVersionTracker(db, config.adapter, true, namespaces)
        : await resolvePostgresVersionTracker(db, config.adapter, false, namespaces);
      batch = selectedTracker && await readPostgresMigrationBatch(db, selectedTracker);
      if (selectedTracker && (batch || pendingCount > 0)) {
        if (plannableLibraries.length > 1 && !selectedTracker.exactNamespace) {
          const names = plannableLibraries.map(({ namespace }) => namespace).join(', ');
          throw new Error(`Cannot verify distinct PostgreSQL tracker rows for ${names} in ${selectedTracker.schema}.${selectedTracker.table}.${selectedTracker.namespace}. Use a namespace column with exact equality.`);
        }
        for (const lib of plannableLibraries) {
          if ((preflightVersions.get(lib) ?? lib.version) < lib.version) assertPostgresTrackerVersion(selectedTracker, lib.version);
          const requireRow = batch?.members.some(({ namespace }) => namespace === lib.namespace);
          const version = await readPostgresTrackedVersion(db, selectedTracker, lib.namespace, requireRow); // NOSONAR S9382: Read versions in planning order.
          if (preflightVersions.get(lib) !== version) {
            throw new Error(`Cannot verify PostgreSQL schema version tracker ${selectedTracker.schema}.${selectedTracker.table} for ${lib.namespace}: the adapter read a different version. Check the tracker configuration and retry.`);
          }
        }
      }
      if (batch) verifyPostgresBatch(batch, preflightVersions);
      if (pendingCount > 0) {
        tracker = selectedTracker;
        const markerUpgrade = tokenTargets.length > 0;
        const freshMixedUpgrade = !batch && markerUpgrade && pendingCount > 1;
        // Current libraries still supply mapping checks when resuming a recorded batch.
        if (batch) appliedTables = appliedTables.filter((table) => batch?.members.some(({ namespace }) => namespace === table.namespace));
        else if (freshMixedUpgrade) appliedTables = [];
        for (const { name, token } of appliedTables) if (token) markerTables.add(name);
        // Only pending members anchor a fresh batch; current tables are checked but never choose its schema.
        const anchors = [...tokenTargets, ...plannedTables].map(({ name }) => name);
        postgresTarget = await resolvePostgresMigrationTarget(db, [...anchors, ...appliedTables.map(({ name }) => name)],
          { recordedSchema: batch?.schema, verifyCandidates: markerUpgrade, requireBatchAnchor: freshMixedUpgrade,
            anchors, pendingTables: plannedTables, adapter: config.adapter });
        const { schema, visibleSchemas, ambiguousTables } = postgresTarget;
        for (const { lib, name, required } of tokenTargets) {
          const marker = await introspectPostgresMarker(db, name, OAUTH_MARKER_COLUMN, // NOSONAR S9382: Verify the token targets in planning order.
            required?.indexes?.map((index) => index.name) ?? [], {
              adapter: config.adapter, namespace: lib.namespace, required: Boolean(required),
              creationSchema: schema, recordedSchema: batch?.schema, visibleSchema: visibleSchemas.get(name),
              candidates: ambiguousTables.get(name),
            });
          if (marker.schema !== schema) {
            const tables = plannedTables.map(({ name }) => `${schema}.${name}`).join(', ');
            throw new Error(`Cannot plan PostgreSQL token table ${marker.schema}.${name} with the selected batch (${tables}). Check search_path or generate the schemas separately.`);
          }
          markers.set(lib, marker);
          if (marker.table || required) markerTables.add(name);
        }
      }
    } else if (connection.dialect === 'postgres') {
      const selectedTracker = await resolvePostgresVersionTracker(db, config.adapter, false, namespaces);
      const active = selectedTracker && await readPostgresMigrationBatch(db, selectedTracker);
      if (selectedTracker && active) {
        const selection = libraryFilter ? `with library filter ${libraryFilter}` : 'without the original libraries';
        throw new Error(`Cannot resume PostgreSQL migration batch ${active.id} in ${active.schema} ${selection}. Check tracker ${selectedTracker.schema}.${selectedTracker.table} and use the original libraries or migration files.`);
      }
    }
    const postgresSchema = postgresTarget?.schema;
    const currentTables = postgresTarget
      ? await introspectPostgresMigrationTables(db, postgresTarget.schema, plannedTables, config.adapter, appliedTables, postgresTarget)
      : await introspectCurrentTables(connection);

    console.log(`   Found ${currentTables.length} existing tables\n`);
    if (connection.dialect === 'sqlite') {
      // A fresh install read before introspection must still have no tracker row: one committed in
      // between is visible to this second read, so the planner never mixes version 0 with newer tables.
      for (const lib of plannableLibraries) {
        if (!isAuthFn(lib)) continue;
        const version = preflightVersions.get(lib);
        if (version === 0) {
          await resolveSQLiteAuthFnTarget(db, config.adapter, lib, 0); // NOSONAR S9382: Re-read catalogs on the shared connection in order.
        } else if (!needsAuthFnMarker(lib, 0)) {
          // An upgrade below v4 records its version unconditionally, so it must not start from a stale one.
          const current = Number(await connection.adapter.getSchemaVersion(lib.namespace)); // NOSONAR S9382: Read versions on the shared connection in order.
          if (current !== version) {
            throw new Error(`The schema version of ${lib.namespace} changed from v${version} to v${current} while planning. Run generate-migration again.`);
          }
        }
      }
    }

    // Plan each library before rendering anything so the batch can be validated together.
    const pendingMigrations: Array<{ plan: MigrationPlan; library: LibrarySchema; tables: TableSchema[]; adapterType: MigrationAdapter }> = [];
    const claims: PostgresPlanClaim[] = [];

    for (const lib of plannableLibraries) {
      console.log(`📝 Analyzing ${lib.namespace}...`);

      // Get current version from database
      const currentVersion = preflightVersions.get(lib)
        ?? await connection.adapter.getSchemaVersion(lib.namespace).catch(async (error: unknown) => {
          if (connection.dialect !== 'sqlite' || config.adapter.type !== 'drizzle' || !config.adapter.drizzle?.schemaVersionsTable ||
              !(error instanceof Error)) throw error;
          // A library selected on its own still uses the same configured version table.
          return (await resolveSQLiteAuthFnTarget(db, config.adapter, { ...lib, tables: [] }, error)).version;
        }); // NOSONAR S9382: Read versions in planning order on the shared connection.
      console.log(`   Current version: ${currentVersion === 0 ? 'not installed' : `v${currentVersion}`}`);
      console.log(`   Target version: v${lib.version}`);

      if (adapterType !== 'drizzle' && adapterType !== 'prisma' && adapterType !== 'kysely') {
        console.log(`   ⚠️  Unsupported adapter type: ${adapterType}`);
        continue;
      }

      const sqliteTarget = sqliteTargets.get(lib);
      const plan = sqliteTarget
        // Plan and prove the v4 DDL on a disposable copy; the migration re-checks the catalog when it applies.
        ? (await planSQLiteAuthFnUpgrade(db, config.adapter, lib, sqliteTarget)).plan // NOSONAR S9382: Read catalogs on the shared connection in order.
        : planPendingMigration({
          dialect: connection.dialect as Dialect,
          library: lib,
          currentVersion,
          currentTables,
          postgresSchema,
          postgresIdentifierLimit: postgresTarget?.identifierLimit,
          postgresMarker: markers.get(lib),
        });
      if (plan === null) {
        console.log(`   ✅ Already up-to-date\n`);
        continue;
      }

      const tableDiffs = plan.changes;
      plan.postgresTracker = tracker;
      if (postgresSchema) claims.push(...postgresPlanClaims(lib, tableDiffs));

      if (tableDiffs.length === 0) {
        console.log(`   ℹ️  No physical schema changes detected; generating version-only migration`);
      }

      if (tableDiffs.length > 0) {
        console.log(`   Found ${tableDiffs.length} change(s):`);
        for (const diff of tableDiffs) {
          if (diff.action === 'create') {
            console.log(`      - CREATE table ${diff.tableName}`);
          } else if (diff.action === 'alter') {
            console.log(`      - ALTER table ${diff.tableName}`);
            if (diff.missingColumns && diff.missingColumns.length > 0) {
              console.log(`        + Add columns: ${diff.missingColumns.join(', ')}`);
            }
            if (diff.extraColumns && diff.extraColumns.length > 0) {
              console.log(`        - Extra columns: ${diff.extraColumns.join(', ')}`);
            }
          } else if (diff.action === 'drop') {
            console.log(`      - DROP table ${diff.tableName}`);
          }
        }
      }

      pendingMigrations.push({ plan, library: lib, tables: lib.tables, adapterType });
    }

    assertSQLiteVerifiedSiblings(pendingMigrations);
    if (connection.dialect === 'sqlite') {
      const freshAuth = new Set(pendingMigrations.filter(({ library, plan }) => isAuthFn(library) && plan.fromVersion === 0).map(({ plan }) => plan));
      await assertSQLiteFreshAuthFnClaims(db, pendingMigrations, freshAuth, adapterType === 'drizzle' && !config.adapter.drizzle?.schemaVersionsTable);
    }

    if (tracker) assertPostgresSingleLineIdentifiers(postgresSchema ?? tracker.schema, pendingMigrations);
    const isBatchRetry = batch !== undefined;
    if (tracker && postgresSchema && (batch || (pendingMigrations.length > 1 &&
      plannableLibraries.some((lib) => needsPostgresAuthFnMarker(connection.dialect, lib, preflightVersions.get(lib) ?? lib.version))))) {
      const members = pendingMigrations.map(({ plan: { namespace, fromVersion, toVersion }, library }) =>
        ({ namespace, fromVersion, toVersion, schemaDigest: postgresLibrarySchemaDigest(library) }));
      batch ??= { id: randomUUID(), schema: postgresSchema, trackerColumns: [tracker.namespace, tracker.version], members };
      const name = postgresBatchTable(tracker);
      const reserved = new Set([name]);
      if (adapterType === 'kysely') {
        reserved.add(postgresHistoryReceiptTable(tracker));
        await assertPostgresHistoryReceiptTarget(db, tracker);
      }
      if (new Set(members.map(({ namespace }) => namespace)).size !== members.length ||
        (tracker.schema === postgresSchema && claims.some((claim) => claim.kind !== 'column' && reserved.has(claim.name)))) {
        throw new Error(`Cannot plan PostgreSQL migration batch in ${tracker.schema}: conflicting namespaces or reserved relation claims (${[...reserved].join(', ')}).`);
      }
      for (const { plan } of pendingMigrations) plan.postgresBatch = batch;
    }
    if (postgresTarget && claims.length) {
      const { schema, identifierLimit } = postgresTarget;
      const names = [...new Set(claims.filter(({ kind }) => kind !== 'column')
        .flatMap(({ kind, name, table }) => kind === 'index' ? [name, table] : [name]))];
      const objects = await introspectPostgresSchemaObjects(getRawConnection(connection), schema, names);
      assertPostgresPlanClaims(schema, identifierLimit, claims, objects, markerTables);
    }

    if (tracker && markers.size > 0) {
      // Any version-only member could be the first file applied from a fresh upgrade batch.
      const versionOnly = pendingMigrations.find(({ library, plan }) =>
        (markers.has(library) || !isBatchRetry) && !claims.some(({ namespace }) => namespace === plan.namespace));
      if (versionOnly) {
        const { library, plan: { namespace } } = versionOnly;
        const operation = markers.has(library) ? `AuthFn upgrade of ${namespace}` : `migration of ${namespace} in the AuthFn upgrade batch`;
        throw new Error(`Cannot verify PostgreSQL tracker ${tracker.schema}.${tracker.table} for the version-only ${operation}: ` +
          'tracker provenance is unavailable. Keep the current schema and tracker versions until tracker verification is supported (AUTH-83).');
      }
    }

    if (isBatchRetry && !dryRun && fs.existsSync(migrationsDir)) {
      const files = fs.readdirSync(migrationsDir);
      for (const { plan } of pendingMigrations) {
        const name = `_${plan.namespace}_v${plan.toVersion}`;
        const original = files.find((file) => file.replace(/^\d+/, '').replace(/\.(sql|ts)$/, '') === name);
        if (original) throw new Error(`Cannot regenerate PostgreSQL migration ${original}: the pending file is already in ${migrationsDir}. Apply it or move it out of the migration directory before regenerating.`);
      }
    }
    const generatedFiles = pendingMigrations.map(({ plan, tables, adapterType: adapter }) =>
      renderMigration(adapter, plan, tables, connection.dialect as Dialect));
    for (const file of generatedFiles) console.log(`   ✅ Generated: ${file.filename}\n`);
    if (generatedFiles.length === 0) {
      console.log('✨ No migrations needed - all schemas are up-to-date!');
    } else if (dryRun) {
      console.log('📄 Dry run - showing generated files:\n');
      for (const file of generatedFiles) {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`File: ${file.filename}`);
        console.log('='.repeat(60));
        console.log(file.content);
      }
      console.log(`\n${'='.repeat(60)}\n`);
      console.log('💡 Run without --dry-run to write these files');
    } else {
      // Ensure migrations directory exists
      if (!fs.existsSync(migrationsDir)) {
        fs.mkdirSync(migrationsDir, { recursive: true });
        console.log(`📁 Created directory: ${migrationsDir}\n`);
      }

      console.log('💾 Writing migration files...\n');
      for (const file of generatedFiles) {
        const fullPath = path.join(migrationsDir, file.filename);

        // For Prisma, need to create directory for migration
        if (adapterType === 'prisma') {
          const migrationDir = path.dirname(fullPath);
          if (!fs.existsSync(migrationDir)) {
            fs.mkdirSync(migrationDir, { recursive: true });
          }
        }

        fs.writeFileSync(fullPath, file.content, 'utf-8');
        console.log(`   ✅ ${fullPath}`);
      }

      console.log(`\n✨ Generated ${generatedFiles.length} migration file(s)`);
      console.log('\n💡 Next steps:');
      console.log('   1. Review the generated migration files');
      const verifiedSQLite = pendingMigrations.some(({ plan }) => plan.sqliteVerification);
      console.log(verifiedSQLite
        ? '   2. Apply the migrations with your ORM\'s migration runner, which stops on the first error:'
        : '   2. Apply migrations using your ORM tool:');
      if (adapterType === 'drizzle') {
        console.log(verifiedSQLite ? '      drizzle-orm migrate()' : '      npx drizzle-kit push');
      } else if (adapterType === 'prisma') {
        console.log('      npx prisma migrate deploy');
      } else if (adapterType === 'kysely') {
        console.log('      npx kysely migrate latest');
      }
      console.log('   3. (Optional) Run `superfunctions migrate` to apply via CLI');
    }
  };

  try {
    await generate();
  } catch (generationError) {
    try {
      await connection.close();
    } catch (closeError) {
      console.error('❌ Failed to close database connection:', closeError instanceof Error ? closeError.message : closeError);
    }
    throw generationError;
  }
  await connection.close();
}

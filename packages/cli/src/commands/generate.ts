/**
 * Generate command - create migration files from schema diffs
 */

import fs from 'node:fs';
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
  resolvePhysicalTableName,
} from '../utils/schema-diff.js';
import {
  generateDrizzleMigration,
  generatePrismaMigration,
  generateKyselyMigration,
  type Dialect,
} from '../utils/generators.js';
import {
  introspectPostgres,
  introspectMySQL,
  mysqlColumnHasCheck,
  mysqlConnectionDatabase,
  introspectSQLite,
  type DatabaseTable,
} from '../utils/introspection.js';
import { parseLibraryInitializations } from '../utils/parse-library-init.js';
import { getSuperfunctionsRegistry, discoverSuperfunctionsPackages } from '../utils/discover-packages.js';
import { autoDiscoverLibraryFiles, toRelativePaths } from '../utils/auto-discover.js';
import type { TableSchema } from '@superfunctions/db';

interface LibrarySchema {
  libraryName?: string;
  namespace: string;
  version: number;
  tables: TableSchema[];
}

const AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH = 767;
const OAUTH_MARKER_COLUMN = 'placement_retired_index_id';
const OAUTH_TOKEN_MODEL = 'oauth_provider_tokens';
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

export function createPendingMigration(input: {
  adapterType: 'drizzle' | 'prisma' | 'kysely';
  dialect: Dialect;
  library: LibrarySchema;
  currentVersion: number;
  currentTables: DatabaseTable[];
  mysqlTableNamesIgnoreCase?: boolean;
}): {
  tableDiffs: ReturnType<typeof diffTables>;
  migrationFile: { filename: string; content: string };
} | null {
  const { adapterType, dialect, library, currentVersion, currentTables } = input;
  if (currentVersion >= library.version) return null;

  const isAuthFn = library.libraryName === 'authfn' || (!library.libraryName && library.namespace === 'authfn');
  const tableName = resolvePhysicalTableName(library.namespace, OAUTH_TOKEN_MODEL);
  const columnName = OAUTH_MARKER_COLUMN;
  const foldCase = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const foldTable = dialect === 'sqlite' || (dialect === 'mysql' && input.mysqlTableNamesIgnoreCase);
  const tokenTable = isAuthFn && currentVersion < 4 && library.version >= 4
    ? currentTables.find((table) => (foldTable ? foldCase(table.name) : table.name) === tableName)
    : undefined;
  const marker = tokenTable?.columns.find((column) =>
    (dialect === 'postgres' ? column.columnName : foldCase(column.columnName)) === columnName,
  );
  // Introspection can preserve casing even when SQL resolves the canonical name.
  const tables = tokenTable
    ? currentTables.map((table) => table === tokenTable ? {
      ...table,
      name: tableName,
      columns: table.columns.map((column) => column === marker ? { ...column, columnName } : column),
    } : table)
    : currentTables;
  const preserveAuthFnV1MySqlText =
    dialect === 'mysql' &&
    isAuthFn &&
    currentVersion > 0 &&
    library.version >= 2;
  const tableDiffs = diffTables(library.tables, tables, library.namespace, {
    preserveUnboundedMySqlStringColumnLengths: preserveAuthFnV1MySqlText
      ? authFnV1UnboundedMySqlColumnLengths(library.namespace)
      : undefined,
  });

  const storesIndexId = marker && (dialect === 'sqlite'
    ? /text|clob|char/i.test(marker.dataType) && !/int/i.test(marker.dataType)
    : /^(character varying|varchar|text|mediumtext|longtext)$/i.test(marker.dataType) &&
      (marker.maxLength == null || marker.maxLength >= 255));
  const nullDefault = marker?.defaultValue == null || (dialect !== 'mysql' &&
    /^(?:\(\s*)*NULL(?:\s*::\s*(?:text|character varying|varchar)(?:\(\d+\))?)?(?:\s*\))*$/i.test(marker.defaultValue.trim()));
  const blocksMarker = tokenTable?.hasMarkerConstraint || marker?.isPrimaryKey || marker?.isUnique ||
    tokenTable?.indexes.some((index) => index.isUnique && index.columns.some((column) => column?.toLowerCase() === columnName)) ||
    tokenTable?.constraints.some((constraint) => constraint.columns.some((column) => column.toLowerCase() === columnName));
  if (tokenTable && (!marker?.isNullable || marker.generationExpression || marker.isGenerated ||
      marker.domainName || !storesIndexId || !nullDefault || blocksMarker)) {
    // Static plugin discovery can omit the table that needs the new column.
    const addsMarker = !marker && tableDiffs.some((diff) =>
      diff.tableName === tableName && diff.action === 'alter' && diff.missingColumns?.includes(columnName),
    );
    if (!addsMarker) {
      throw new Error(
        `Cannot advance AuthFn schema '${library.namespace}' to v${library.version}: ` +
        `${tableName}.${columnName} ${marker ? 'must be nullable and writable with a NULL default' : 'is missing and the migration would not add it'}. ` +
        'Apply the OAuth provider schema with a nullable, writable string column of at least 255 characters, a NULL default and no restrictions on placement index IDs before retrying.',
      );
    }
  }

  const plan = createMigrationPlan(
    library.namespace,
    currentVersion,
    library.version,
    tableDiffs,
  );
  const migrationFile = adapterType === 'drizzle'
    ? generateDrizzleMigration(plan, library.tables, dialect)
    : adapterType === 'prisma'
      ? generatePrismaMigration(plan, library.tables, dialect)
      : generateKyselyMigration(plan, library.tables, dialect);

  return { tableDiffs, migrationFile };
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
    const db = typeof rawConn.all === 'function' ? rawConn : {
      all: (sql: string, params: unknown[] = []) => typeof rawConn.$queryRawUnsafe === 'function'
        ? rawConn.$queryRawUnsafe(sql, ...params)
        : rawConn.prepare(sql).all(...params),
    };
    return introspectSQLite(db, undefined, OAUTH_MARKER_COLUMN);
  }
  throw new Error(`Unsupported dialect: ${connection.dialect}`);
}

async function mysqlTableNamesIgnoreCase(connection: AdapterConnection): Promise<boolean> {
  const raw = getRawConnection(connection);
  const sql = 'SELECT @@lower_case_table_names AS case_mode';
  const rows = typeof raw.$queryRawUnsafe === 'function'
    ? await raw.$queryRawUnsafe(sql)
    : (await (typeof raw.promise === 'function' ? raw.promise() : raw).query(sql))[0];
  return Number(rows[0]?.case_mode) > 0;
}

async function postgresOAuthTokenTables(connection: AdapterConnection, tables: DatabaseTable[], namespace: string) {
  const name = resolvePhysicalTableName(namespace, OAUTH_TOKEN_MODEL);
  const db = getRawConnection(connection);
  // The generated SQL uses an unqualified table name and follows search_path.
  const { rows: [relation] } = await db.query(`
    SELECT n.nspname AS schema, EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_constraint co
        ON (co.conrelid = a.attrelid AND a.attnum = ANY(co.conkey))
        OR (co.confrelid = a.attrelid AND a.attnum = ANY(co.confkey))
      WHERE a.attrelid = c.oid AND a.attname = $2
    ) AS "hasMarkerConstraint" FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = pg_catalog.to_regclass(pg_catalog.quote_ident($1))`, [name, OAUTH_MARKER_COLUMN]);
  const otherTables = tables.filter((table) => table.name !== name);
  if (!relation) return otherTables;
  const candidates = relation.schema === 'public' ? tables : await introspectPostgres(db, relation.schema, name);
  const tokenTable = candidates.find((table) => table.name === name);
  if (!tokenTable) throw new Error(`Cannot inspect the resolved AuthFn OAuth token table '${relation.schema}.${name}'.`);
  return [...otherTables, { ...tokenTable, hasMarkerConstraint: relation.hasMarkerConstraint }];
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
      config.autoDiscover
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
  const allLibraryInits: any[] = [];

  for (const filePath of filesToParse) {
    if (!fs.existsSync(filePath)) {
      console.log(`   ⚠️  File not found: ${filePath}`);
      continue;
    }

    try {
      const inits = parseLibraryInitializations(filePath, registry);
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

  // Load library configs and generate schemas
  const librarySchemas: LibrarySchema[] = [];

  for (const init of libraryInitsToProcess) {
    try {
      console.log(`📖 Processing ${init.libraryName}...`);

      // Import library's schema generator
      const libraryPackage = await import(init.packageName);

      if (!libraryPackage.getSchema) {
        console.log(`   ⚠️  ${init.libraryName} doesn't export getSchema function`);
        console.log(`   Library must export getSchema(config) for CLI integration`);
        console.log(`   Skipping...\n`);
        continue;
      }

      // Generate schema from extracted config
      const schema = libraryPackage.getSchema(init.config);

      librarySchemas.push({
        libraryName: init.libraryName,
        namespace: init.config.namespace || init.libraryName,
        version: schema.version,
        tables: schema.schemas,
      });

      console.log(`   ✅ Generated schema (v${schema.version}, ${schema.schemas.length} tables)\n`);
    } catch (e: any) {
      console.error(`   ❌ Error processing ${init.libraryName}:`, e.message);
      console.log(`   Skipping...\n`);
    }
  }

  if (librarySchemas.length === 0) {
    console.log('❌ No valid schemas generated');
    process.exitCode = 1;
    return;
  }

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

  try {
    // Initialize adapter
    await connection.adapter.initialize();

    // Introspect current database schema
    console.log('🔍 Introspecting database schema...');
    const currentTables = await introspectCurrentTables(connection);

    console.log(`   Found ${currentTables.length} existing tables\n`);

    // Generate migrations for each library
    const generatedFiles: Array<{ namespace: string; filename: string; content: string }> = [];
    let foldMySqlTables: boolean | undefined;

    for (const lib of librarySchemas) {
      console.log(`📝 Analyzing ${lib.namespace}...`);

      // Get current version from database
      const currentVersion = await connection.adapter.getSchemaVersion(lib.namespace);
      console.log(`   Current version: ${currentVersion === 0 ? 'not installed' : `v${currentVersion}`}`);
      console.log(`   Target version: v${lib.version}`);

      if (adapterType !== 'drizzle' && adapterType !== 'prisma' && adapterType !== 'kysely') {
        console.log(`   ⚠️  Unsupported adapter type: ${adapterType}`);
        continue;
      }

      let tables = currentTables;
      if (lib.libraryName === 'authfn' && currentVersion < 4 && lib.version >= 4) {
        if (connection.dialect === 'postgres') tables = await postgresOAuthTokenTables(connection, tables, lib.namespace);
        if (connection.dialect === 'mysql') {
          foldMySqlTables ??= await mysqlTableNamesIgnoreCase(connection);
          const name = resolvePhysicalTableName(lib.namespace, OAUTH_TOKEN_MODEL);
          const tokenTable = tables.find((table) => (foldMySqlTables ? table.name.toLowerCase() : table.name) === name);
          if (tokenTable?.columns.some((column) => column.columnName.toLowerCase() === OAUTH_MARKER_COLUMN)) {
            const hasMarkerConstraint = await mysqlColumnHasCheck(getRawConnection(connection), tokenTable.name, OAUTH_MARKER_COLUMN);
            tables = tables.map((table) => table === tokenTable ? { ...table, hasMarkerConstraint } : table);
          }
        }
      }
      const pending = createPendingMigration({
        adapterType,
        dialect: connection.dialect as Dialect,
        library: lib,
        currentVersion,
        currentTables: tables,
        mysqlTableNamesIgnoreCase: foldMySqlTables,
      });
      if (pending === null) {
        console.log(`   ✅ Already up-to-date\n`);
        continue;
      }

      const { tableDiffs, migrationFile } = pending;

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

      generatedFiles.push({
        namespace: lib.namespace,
        filename: migrationFile.filename,
        content: migrationFile.content,
      });

      console.log(`   ✅ Generated: ${migrationFile.filename}\n`);
    }

    if (generatedFiles.length === 0) {
      console.log('✨ No migrations needed - all schemas are up-to-date!');
      return;
    }

    // Write files (unless dry run)
    if (dryRun) {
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
      console.log('   2. Apply migrations using your ORM tool:');
      if (adapterType === 'drizzle') {
        console.log('      npx drizzle-kit push');
      } else if (adapterType === 'prisma') {
        console.log('      npx prisma migrate deploy');
      } else if (adapterType === 'kysely') {
        console.log('      npx kysely migrate latest');
      }
      console.log('   3. (Optional) Run `superfunctions migrate` to apply via CLI');
    }
  } finally {
    await connection.close();
  }
}

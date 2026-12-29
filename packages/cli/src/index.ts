/**
 * @superfunctions/cli
 *
 * CLI tool for schema management and migrations
 */

// Re-export types from @superfunctions/db
import type { RuntimeStores } from '@superfunctions/db';
import type { LintConfig } from '@superfunctions/project';

export type {
  TableSchema,
  TableSchemaMap,
  FieldSchema,
  IndexSchema,
  RuntimeStores,
} from '@superfunctions/db';

export type { LintAdoption, LintConfig, LintConfigError, LintDecline, LintException, LintSeverity } from '@superfunctions/project';

// Config types
export interface SuperfunctionsConfig {
  adapter: AdapterConfig;
  migrationsDir?: string;
  stores?: RuntimeStores;
  lint?: LintConfig;

  // Array of file paths that contain library initializations
  // Example: ['./src/conduct.ts', './src/auth.ts']
  libraries?: string[];

  // Auto-discover library initialization files
  // true: Use default patterns
  // object: Custom patterns and exclusions
  autoDiscover?: boolean | {
    patterns: string[];
    exclude?: string[];
  };
}

export type LintOnlyConfig = {
  lint: LintConfig;
} & Partial<Record<Exclude<keyof SuperfunctionsConfig, 'lint'>, undefined>>;

export interface AdapterConfig {
  type: 'drizzle' | 'prisma' | 'kysely';  // TODO: Add 'mongodb' when MongoDBConfig is implemented
  drizzle?: DrizzleConfig;
  prisma?: PrismaConfig;
  kysely?: KyselyConfig;
}

/** The namespace settings the runtime Drizzle adapter builds its registry keys from. */
export interface DrizzleNamespaceConfig {
  /** Whether the runtime adapter namespaces its keys. */
  enabled: boolean;
  /** Global prefix before the library namespace name. */
  prefix?: string;
  /** Joins the prefix, name and model. Default: '_'. */
  separator?: string;
  /** Library namespace name passed to the adapter factory. Default: 'default', the name `drizzleAdapter` uses. */
  name?: string;
}

export interface DrizzleConfig {
  dialect: 'postgres' | 'mysql' | 'sqlite';
  connectionString?: string;
  filename?: string;
  poolConfig?: any;
  schema?: Record<string, any>;
  /** The runtime adapter's namespace settings. Omitted means disabled, as in `drizzleAdapter`. */
  namespace?: DrizzleNamespaceConfig;
  schemaVersionsTable?: any;
}

export interface PrismaConfig {
  prisma: any;
  modelMap?: Record<string, string>;
  schemaVersionsTable?: string;
}

export interface KyselyConfig {
  dialect: 'postgres' | 'mysql' | 'sqlite';
  connectionString?: string;
  filename?: string;
  poolConfig?: any;
  schemaVersionsTable?: string;
}

// Untyped calls select the first overload. Parameters and ReturnType use the last.
export function defineConfig(config: SuperfunctionsConfig): SuperfunctionsConfig;
export function defineConfig(config: LintOnlyConfig): LintOnlyConfig;
export function defineConfig(config: SuperfunctionsConfig): SuperfunctionsConfig;
export function defineConfig(config: SuperfunctionsConfig | LintOnlyConfig): SuperfunctionsConfig | LintOnlyConfig {
  return config;
}

export {
  loadConfigModule,
  type LoadConfigModuleOptions,
  type LoadedConfigModule,
  type LoadedConfigModuleContext,
} from './utils/load-config-module.js';
export { loadLibraryConfig } from './utils/load-library-config.js';

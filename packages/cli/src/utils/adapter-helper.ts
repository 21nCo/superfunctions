/**
 * Helper to create adapters from CLI config for database operations
 */

import { NamespaceManager, type Adapter } from '@superfunctions/db';
import type { AdapterConfig, DrizzleConfig, SuperfunctionsConfig } from '../index.js';

export const SCHEMA_VERSIONS_MODEL = '_superfunctions_schema_versions';

/** A model's physical SQLite table and its field-to-column names, as the runtime adapter maps them. */
export interface SQLitePhysicalModel {
  table: string;
  columns: Map<string, string>;
  /** Fields whose column name Drizzle infers from the key, so runtime casing can change it. */
  inferred?: Set<string>;
}

/** The Drizzle registry key the runtime adapter factory looks up for a model, with the factory's own defaults. */
export function drizzleRegistryKey(config: DrizzleConfig | undefined, model: string): string {
  const { enabled = false, prefix, separator = '_', name = 'default' } = config?.namespace ?? {};
  return new NamespaceManager({ enabled, prefix, separator }).apply(name, model);
}

/** Read an application model with the same registry lookup as the runtime adapter. */
export function drizzleRegistryModel(config: DrizzleConfig | undefined, model: string) {
  return config?.schema?.[drizzleRegistryKey(config, model)];
}

interface PrismaModelDefinition {
  dbName?: string | null;
  schema?: string | null;
  fields?: Array<{ name: string; dbName?: string | null }>;
}

export function prismaDelegateModel(client: any, delegate: string | undefined) {
  if (!delegate || !client?.[delegate]) return undefined;
  const models: Record<string, PrismaModelDefinition> = client._runtimeDataModel?.models ?? {};
  // Prisma looks for the uppercase-initial name first, then the exact delegate name.
  const name = [delegate[0].toUpperCase() + delegate.slice(1), delegate].find((key) => Object.hasOwn(models, key));
  return name === undefined ? undefined : { name, definition: models[name] };
}

export function drizzleTableIdentifiers(definition: any): {
  table: unknown;
  columns?: Record<string, { name: string; keyAsName?: boolean; dataType: string }>;
} {
  return { table: definition?.[Symbol.for('drizzle:Name')], columns: definition?.[Symbol.for('drizzle:Columns')] };
}

export function isDrizzleTableAlias(definition: any): boolean {
  return Boolean(definition?.[Symbol.for('drizzle:IsAlias')]);
}

/**
 * Read the physical SQLite mapping the runtime adapter would use for a model.
 * Returns undefined when the CLI config provides no mapping for it; throws when a
 * mapping exists but cannot be read exactly. Unless exactKey is set, other Drizzle keys
 * that could belong to the model are refused, because the config may omit runtime settings.
 * Set tracker only when resolving the dedicated schema-version table.
 */
export function sqlitePhysicalModel(
  config: AdapterConfig, model: string,
  { exactKey = config.drizzle?.namespace !== undefined, tracker = false }: { exactKey?: boolean; tracker?: boolean } = {},
): SQLitePhysicalModel | undefined {
  if (config.type === 'prisma') {
    const delegate = tracker ? config.prisma?.schemaVersionsTable : config.prisma?.modelMap?.[model];
    if (!delegate) return undefined;
    const entry = prismaDelegateModel(config.prisma?.prisma, delegate);
    if (!Array.isArray(entry?.definition.fields)) {
      throw new Error(`Cannot resolve the SQLite table for ${model}: the Prisma client has no model for delegate ${delegate}. Regenerate the Prisma client and retry.`);
    }
    const { name, definition: { dbName, fields } } = entry;
    return { table: dbName ?? name, columns: new Map(fields.map((field) => [field.name, field.dbName ?? field.name])) };
  }
  if (config.type !== 'drizzle') return undefined;
  const registry = config.drizzle?.schema;
  const definition = tracker ? config.drizzle?.schemaVersionsTable : drizzleRegistryModel(config.drizzle, model);
  if (!tracker && registry && !exactKey) {
    // The CLI config has the runtime registry but does not state its namespace settings.
    const alternatives = Object.keys(registry).filter((key) => key !== model && (key.endsWith(model) ||
      key.endsWith(model + 's') || key.endsWith(model + 'es') || (model.endsWith('y') && key.endsWith(model.slice(0, -1) + 'ies'))));
    if (alternatives.some((key) => registry[key] !== definition)) {
      throw new Error(`Cannot resolve the SQLite Drizzle mapping for ${model}: competing runtime keys (${alternatives.join(', ')}). Keep one mapping at ${model}, or set adapter.drizzle.namespace to the runtime adapter's settings, and retry.`);
    }
  }
  // The runtime adapter treats any falsy entry as absent.
  if (!definition) return undefined;
  const { table, columns } = drizzleTableIdentifiers(definition);
  if (typeof table !== 'string' || !columns || isDrizzleTableAlias(definition) ||
      definition[Symbol.for('drizzle:Schema')] !== undefined) {
    throw new Error(`Cannot resolve the SQLite Drizzle mapping for ${model}: expected an unaliased sqliteTable definition.`);
  }
  const entries = Object.entries<{ name: string; keyAsName?: boolean }>(columns);
  // Only a single lowercase word keeps its spelling under Drizzle's snake_case and camelCase options.
  const inferred = new Set(entries.filter(([key, column]) => column.keyAsName && !/^[a-z][a-z0-9]*$/.test(key)).map(([key]) => key));
  return {
    table,
    columns: new Map(entries.filter(([key]) => !inferred.has(key)).map(([key, column]) => [key, column.name])),
    inferred,
  };
}

export interface AdapterConnection {
  adapter: Adapter;
  dialect: 'postgres' | 'mysql' | 'sqlite';
  rawConnection: any;
  close: () => Promise<void>;
}

/**
 * Create an adapter instance from config
 * This connects to the actual database for introspection and migrations
 */
export async function createAdapterFromConfig(
  config: SuperfunctionsConfig
): Promise<AdapterConnection> {
  const adapterType = config.adapter?.type;

  if (!adapterType) {
    throw new Error('adapter.type is required in config');
  }

  switch (adapterType) {
    case 'drizzle':
      return await createDrizzleAdapter(config);
    case 'prisma':
      return await createPrismaAdapter(config);
    case 'kysely':
      return await createKyselyAdapter(config);
    default:
      throw new Error(`Unsupported adapter type: ${adapterType}`);
  }
}

async function createDrizzleAdapter(
  config: SuperfunctionsConfig
): Promise<AdapterConnection> {
  // Import drizzle dynamically
  const drizzleConfig = config.adapter?.drizzle;
  if (!drizzleConfig) {
    throw new Error('adapter.drizzle config is required for Drizzle adapter');
  }

  const dialect = drizzleConfig.dialect;
  if (!dialect) {
    throw new Error('adapter.drizzle.dialect is required');
  }

  let db: any;
  let pool: any;

  // Connect based on dialect
  try {
    if (dialect === 'postgres') {
      const pg = await import('pg');
      pool = new pg.Pool({
        connectionString: drizzleConfig.connectionString,
        ...drizzleConfig.poolConfig,
      });

      const { drizzle } = await import('drizzle-orm/node-postgres');
      db = drizzle(pool);
    } else if (dialect === 'mysql') {
      const mysql = await import('mysql2/promise');
      pool = (mysql as any).createPool({
        uri: drizzleConfig.connectionString,
        ...drizzleConfig.poolConfig,
      });

      const { drizzle } = await import('drizzle-orm/mysql2');
      db = drizzle(pool);
    } else if (dialect === 'sqlite') {
      const Database = await import('better-sqlite3');
      const sqlite = new ((Database as any).default || (Database as any))(drizzleConfig.filename ?? ':memory:');

      const { drizzle } = await import('drizzle-orm/better-sqlite3');
      db = drizzle(sqlite);
      pool = sqlite;
    } else {
      throw new Error(`Unsupported Drizzle dialect: ${dialect}`);
    }
  } catch (e: any) {
    if (e.code === 'MODULE_NOT_FOUND' || e.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error(`Required dependencies not found for Drizzle ${dialect}. Install: npm install ${dialect === 'postgres' ? 'pg' : dialect === 'mysql' ? 'mysql2' : 'better-sqlite3'}`);
    }
    throw e;
  }

  // Import adapter factory
  const { drizzleAdapter } = await import('@superfunctions/db/adapters/drizzle');

  const adapter = drizzleAdapter({
    db,
    dialect,
    schemaVersionsTable: drizzleConfig.schemaVersionsTable,
  });

  return {
    adapter,
    dialect,
    rawConnection: dialect === 'sqlite' ? pool : pool,
    close: async () => {
      if (dialect === 'sqlite') {
        pool.close();
      } else {
        await pool.end();
      }
    },
  };
}

async function createPrismaAdapter(
  config: SuperfunctionsConfig
): Promise<AdapterConnection> {
  const prismaConfig = config.adapter?.prisma;
  if (!prismaConfig) {
    throw new Error('adapter.prisma config is required for Prisma adapter');
  }

  // User must provide their PrismaClient
  if (!prismaConfig.prisma) {
    throw new Error(
      'adapter.prisma.prisma (PrismaClient instance) is required. Import and instantiate it in your config.'
    );
  }

  const { prismaAdapter } = await import('@superfunctions/db/adapters');

  const adapter = prismaAdapter({
    prisma: prismaConfig.prisma,
    modelMap: prismaConfig.modelMap ?? {},
    schemaVersionsTable: prismaConfig.schemaVersionsTable,
  });

  // The client's own provider wins: its datasource can differ from DATABASE_URL.
  const client = prismaConfig.prisma;
  const provider = client._engineConfig?.activeProvider ?? client._activeProvider ?? client.$engineConfig?.activeProvider;
  const datasourceUrl = process.env.DATABASE_URL ?? '';
  let dialect: 'postgres' | 'mysql' | 'sqlite' = 'postgres';
  if (provider ? provider === 'mysql' : datasourceUrl.startsWith('mysql:')) {
    dialect = 'mysql';
  } else if (provider ? provider === 'sqlite' : datasourceUrl.startsWith('file:') || datasourceUrl.includes('sqlite')) {
    dialect = 'sqlite';
  }

  return {
    adapter,
    dialect,
    rawConnection: prismaConfig.prisma,
    close: async () => {
      await prismaConfig.prisma.$disconnect();
    },
  };
}

async function createKyselyAdapter(
  config: SuperfunctionsConfig
): Promise<AdapterConnection> {
  const kyselyConfig = config.adapter?.kysely;
  if (!kyselyConfig) {
    throw new Error('adapter.kysely config is required for Kysely adapter');
  }

  const dialect = kyselyConfig.dialect;
  if (!dialect) {
    throw new Error('adapter.kysely.dialect is required');
  }

  // Import Kysely dynamically
  let Kysely: any;
  try {
    const kyselyModule = await import('kysely');
    Kysely = kyselyModule.Kysely;
  } catch {
    throw new Error('kysely is required as a peer dependency for Kysely adapter');
  }

  let db: any;
  let pool: any;

  try {
    if (dialect === 'postgres') {
      const kyselyModule = await import('kysely');
      const pg = await import('pg');
      pool = new pg.Pool({
        connectionString: kyselyConfig.connectionString,
        ...kyselyConfig.poolConfig,
      });

      db = new Kysely({
        dialect: new kyselyModule.PostgresDialect({ pool }),
      });
    } else if (dialect === 'mysql') {
      const kyselyModule = await import('kysely');
      const mysql = await import('mysql2');
      pool = (mysql as any).createPool({
        uri: kyselyConfig.connectionString,
        ...kyselyConfig.poolConfig,
      });

      db = new Kysely({
        dialect: new kyselyModule.MysqlDialect({ pool }),
      });
    } else if (dialect === 'sqlite') {
      const kyselyModule = await import('kysely');
      const Database = await import('better-sqlite3');
      const sqlite = new ((Database as any).default || (Database as any))(kyselyConfig.filename ?? ':memory:');

      db = new Kysely({
        dialect: new kyselyModule.SqliteDialect({ database: sqlite }),
      });
      pool = sqlite;
    } else {
      throw new Error(`Unsupported Kysely dialect: ${dialect}`);
    }
  } catch (e: any) {
    if (e.code === 'MODULE_NOT_FOUND' || e.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error(`Required dependencies not found for Kysely ${dialect}. Install: npm install kysely ${dialect === 'postgres' ? 'pg' : dialect === 'mysql' ? 'mysql2' : 'better-sqlite3'}`);
    }
    throw e;
  }

  const { kyselyAdapter } = await import('@superfunctions/db/adapters');

  const adapter = kyselyAdapter({
    db,
    dialect,
    schema: {}, // Empty schema map for CLI use
    schemaVersionsTable: kyselyConfig.schemaVersionsTable ?? '_superfunctions_schema_versions',
  });

  return {
    adapter,
    dialect,
    rawConnection: pool,
    close: async () => {
      if (dialect === 'sqlite') {
        pool.close();
      } else {
        await pool.end();
      }
    },
  };
}

/**
 * Get raw database connection for introspection
 */
export function getRawConnection(connection: AdapterConnection): any {
  return connection.rawConnection;
}

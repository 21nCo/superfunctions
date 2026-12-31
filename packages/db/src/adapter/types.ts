/**
 * Core type definitions for the adapter system
 */

import type { AdapterCapabilities } from './capabilities.js';
import type { FindRelatedPageParams, RelatedPage, RelatedPageIndex, RelatedPageScope } from './related-page.js';

// ============================================================================
// Adapter Interface
// ============================================================================

export interface Adapter {
  // Metadata
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly capabilities: AdapterCapabilities;

  // Core CRUD operations
  create<T = any>(params: CreateParams): Promise<T>;
  findOne<T = any>(params: FindOneParams): Promise<T | null>;
  findMany<T = any>(params: FindManyParams): Promise<T[]>;
  findRelatedPage?<T = any>(params: FindRelatedPageParams): Promise<RelatedPage<T>>;
  /** Applies the same exact namespace to both sides of the page query. */
  findRelatedPageInNamespace?<T = any>(params: FindRelatedPageParams, scope: RelatedPageScope): Promise<RelatedPage<T>>;
  update<T = any>(params: UpdateParams): Promise<T>;
  delete(params: DeleteParams): Promise<void>;

  // Batch operations
  createMany<T = any>(params: CreateManyParams): Promise<T[]>;
  updateMany(params: UpdateManyParams): Promise<number>;
  deleteMany(params: DeleteManyParams): Promise<number>;

  // Advanced operations
  upsert<T = any>(params: UpsertParams): Promise<T>;
  count(params: CountParams): Promise<number>;

  // Transaction support
  transaction<R>(callback: (trx: TransactionAdapter) => Promise<R>, options?: {
    isolationLevel: TransactionIsolation;
    /** Unix time in milliseconds. Requires capabilities.transactions.postgresTransaction. */
    commitDeadlineMs?: number;
    /** Checked before and during COMMIT. Requires capabilities.transactions.postgresTransaction. */
    signal?: AbortSignal;
  }): Promise<R>;

  // Lifecycle management
  initialize(): Promise<void>;
  isHealthy(): Promise<HealthStatus>;
  close(): Promise<void>;

  // Schema management
  getSchemaVersion(namespace: string): Promise<number>;
  setSchemaVersion(namespace: string, version: number): Promise<void>;
  validateSchema(schema: TableSchema): Promise<ValidationResult>;

  // Optional: Schema generation for CLI
  createSchema?(params: CreateSchemaParams): Promise<SchemaCreation>;

  /** Raw CRUD for internal tables, bypasses ORM schema resolution */
  readonly internal: InternalCrud;

  /**
   * Parameterized SQL on the adapter's own connection, for statements the CRUD
   * API cannot express. Present on SQL adapters (Drizzle, Kysely) only.
   */
  readonly rawSql?: RawSqlExecutor;

  /**
   * Resolve CRUD identifiers and read foreign-key metadata on the same SQLite connection.
   * Kysely inspection requires plugins to rewrite table and column names independently
   * of other query clauses. Clause-dependent rewrites fall outside the guarantee.
   */
  inspectSqliteModel?(params: InspectSqliteModelParams): Promise<SqliteModelInspection>;
}

export interface InspectSqliteModelParams {
  model: string;
  fields: readonly string[];
}

export type SqliteForeignKeyAction = 'NO ACTION' | 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT';

export interface SqliteForeignKey {
  sourceTable: string;
  sourceColumns: readonly string[];
  targetTable: string;
  /** In source-column order. Null entries represent an omitted target column list. */
  targetColumns: readonly (string | null)[];
  onDelete: SqliteForeignKeyAction;
  onUpdate: SqliteForeignKeyAction;
}

export interface SqliteModelInspection {
  table: string;
  schema: string;
  /** Physical column names keyed by the requested logical fields. */
  columns: Readonly<Record<string, string>>;
  foreignKeys: readonly SqliteForeignKey[];
}

export interface TransactionAdapter extends Omit<Adapter, 'transaction' | 'close'> {
  /** Delete the same matches as deleteMany and return their logical row images in unspecified order. */
  deleteManyReturning?<T = any>(params: DeleteManyParams): Promise<T[]>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface HealthStatus {
  healthy: boolean;
  connections?: {
    active: number;
    idle: number;
    max: number;
  };
  lastError?: Error;
  uptime: number;
}

// ============================================================================
// Operation Parameters
// ============================================================================

export interface CreateParams {
  model: string; // Table name
  data: Record<string, any>; // Data to insert
  select?: string[]; // Fields to return
  namespace?: string; // Library namespace
}

export interface FindOneParams {
  model: string;
  where: WhereNode[];
  select?: string[];
  join?: JoinConfig;
  namespace?: string;
}

export interface FindManyParams extends FindOneParams {
  limit?: number;
  offset?: number;
  orderBy?: OrderBy[];
}

export interface UpdateParams {
  model: string;
  where: WhereNode[];
  data: Record<string, any>;
  select?: string[];
  namespace?: string;
}

export interface DeleteParams {
  model: string;
  where: WhereNode[];
  namespace?: string;
}

export interface CreateManyParams {
  model: string;
  data: Record<string, any>[];
  select?: string[];
  namespace?: string;
}

export interface UpdateManyParams {
  model: string;
  where: WhereNode[];
  data: Record<string, any>;
  namespace?: string;
}

export interface DeleteManyParams {
  model: string;
  where: WhereNode[];
  namespace?: string;
}

export interface UpsertParams {
  model: string;
  where: WhereNode[];
  create: Record<string, any>;
  update: Record<string, any>;
  select?: string[];
  namespace?: string;
  /** Explicit ON CONFLICT target column(s). When set, overrides columns derived from `where`. */
  conflictTarget?: string | string[];
}

export interface CountParams {
  model: string;
  where?: WhereNode[];
  namespace?: string;
}

// ============================================================================
// Query Building Types
// ============================================================================

export interface WhereClause {
  field: string;
  operator:
    | 'eq'
    /** Exact text equality, subject to the adapter's exactStringEquality capability. */
    | 'eq_exact'
    | 'ne'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'in'
    | 'not_in'
    | 'contains'
    | 'starts_with'
    | 'ends_with'
    /**
     * Case-insensitive substring match on text fields; `value` is a string. Parity
     * between databases covers ASCII letters. Subject to the adapter's
     * caseInsensitiveContains capability.
     */
    | 'icontains'
    /**
     * Match the whole text of a field against a pattern: `%` is any sequence, `_`
     * is one UTF-16 code unit, and there is no escape character. `like` is
     * case-sensitive and `ilike` is not; parity between databases covers ASCII
     * letters. On MySQL, `_` in `like` is one byte and `ilike` follows the column's
     * collation. A value that is not read as a string, such as `NULL`, matches none
     * of them, negated or not.
     * Subject to the adapter's likePatterns capability.
     */
    | 'like'
    | 'ilike'
    | 'not_like'
    | 'not_ilike'
    /**
     * Matches when the field holds a JSON array with at least one string element
     * equal to one of `value` (a `string[]`). Exact and case-sensitive. Subject to
     * the adapter's jsonArrayMembership capability.
     */
    | 'json_array_contains_any';
  value: any;
  /** Joins this clause to everything before it in the top-level list. Ignored inside a group. */
  connector?: 'AND' | 'OR';
}

/**
 * A nested boolean group, subject to the adapter's whereGroups capability.
 *
 * - `and` matches when every member matches; an empty `and` matches every row.
 * - `or` matches when any member matches; an empty `or` matches no row.
 * - `not` negates the AND of its members, so an empty `not` matches no row.
 *
 * In the top-level where list a group is joined to everything before it with AND.
 * Groups nest at most 8 levels deep, and a statement that uses them holds at most
 * 256 clauses.
 */
export interface WhereGroup {
  group: 'and' | 'or' | 'not';
  clauses: WhereNode[];
  // Never set. Code that reads clause fields from a where list still compiles.
  field?: never;
  operator?: never;
  value?: never;
  connector?: never;
}

export type WhereNode = WhereClause | WhereGroup;

export interface OrderBy {
  field: string;
  direction: 'asc' | 'desc';
  /**
   * Where `findMany` puts rows whose field is NULL, in either direction. Unset keeps
   * the database's default. Requires `capabilities.operations.orderNullPlacement`.
   */
  nulls?: 'first' | 'last';
}

export interface JoinConfig {
  model: string;
  on: {
    field: string;
    foreignField: string;
  };
  type?: 'inner' | 'left' | 'right';
}

// ============================================================================
// Schema Types
// ============================================================================

export interface TableSchema {
  modelName: string;
  fields: Record<string, FieldSchema>;
  indexes?: IndexSchema[];
  constraints?: ConstraintSchema[];
  relatedPageIndexes?: readonly RelatedPageIndex[];
}

export type DateFieldValueType = 'date' | 'iso-string' | 'epoch-ms';

export type DateFieldStorageType =
  | 'timestamp'
  | 'timestamptz'
  | 'iso-text'
  | 'epoch-ms-integer'
  | 'epoch-ms-bigint';

export interface FieldSchema {
  type: 'string' | 'number' | 'boolean' | 'date' | 'datetime' | 'json' | 'bigint';
  required?: boolean;
  unique?: boolean;
  /** Maximum stored string length. MySQL migrations emit VARCHAR(length). */
  maxLength?: number;
  defaultValue?: any;
  /**
   * Runtime value shape expected by the library for `date`/`datetime` fields.
   * Defaults to `date` for legacy `type: "date"` schemas.
   */
  dateValueType?: DateFieldValueType;
  /**
   * Physical value shape used by the adapter/storage layer.
   * Defaults are derived from `dateValueType`.
   */
  dateStorageType?: DateFieldStorageType;
  /** Explicit JSON representation. Native preserves driver behavior; json-text serializes JSON into TEXT columns. */
  jsonStorageType?: "native" | "json-text";
  /** Boolean storage representation; inferred from adapter capabilities when omitted. */
  booleanStorageType?: "native" | "integer";
  references?: {
    model: string;
    field: string;
    onDelete?: 'cascade' | 'set null' | 'restrict';
    onUpdate?: 'cascade' | 'set null' | 'restrict';
  };
  fieldName?: string; // Custom column name
}

export interface IndexSchema {
  name: string;
  fields: string[];
  unique?: boolean;
}

export interface ConstraintSchema {
  name: string;
  type: 'check' | 'unique' | 'foreign_key';
  fields: string[];
  check?: string; // SQL check expression
}

export type TableSchemaMap = Record<string, TableSchema>;

export type AdapterSchemaInput =
  | TableSchemaMap
  | TableSchema[]
  | {
      schemas: TableSchema[];
    };

export interface ValidationResult {
  valid: boolean;
  errors?: string[];
}

export interface CreateSchemaParams {
  schema: TableSchemaMap;
  namespace?: string;
}

export interface SchemaCreation {
  sql?: string;
  success: boolean;
  errors?: string[];
}

// ============================================================================
// Factory Types
// ============================================================================

export interface RowLevelNamespaceConfig {
  /** Enable row-level namespace filtering. Default: false. */
  enabled: boolean;
  /** Column name for the discriminator. Default: "__ns". */
  columnName?: string;
  /** Whether namespace is mandatory on every CRUD call. Default: true. */
  mandatory?: boolean;
}

export interface AdapterFactoryConfig {
  // Required
  adapterId: string;
  adapterName?: string;

  // Capabilities (optional, defaults provided)
  capabilities?: Partial<Adapter['capabilities']>;

  // Type support
  supportsJSON?: boolean;
  supportsDates?: boolean;
  supportsBooleans?: boolean;
  supportsNumericIds?: boolean;

  // Naming conventions
  usePlural?: boolean;
  caseStyle?: 'snake_case' | 'camelCase' | 'PascalCase';

  // Namespace configuration
  namespace?: {
    enabled: boolean;
    separator?: string;
    prefix?: string;
    schemaSupport?: boolean;
  };

  // Transaction support
  transaction?:
    | boolean
    | {
        enabled: boolean;
        isolationLevel?: TransactionIsolation;
        timeout?: number;
      };

  // Key mapping (e.g., MongoDB _id)
  mapKeysInput?: Record<string, string>;
  mapKeysOutput?: Record<string, string>;

  // Custom ID generation
  customIdGenerator?: () => string | number;
  disableIdGeneration?: boolean;

  // Row-level namespace isolation
  rowLevelNamespace?: RowLevelNamespaceConfig;

  // Debug logging
  debug?:
    | boolean
    | {
        logQueries?: boolean;
        logResults?: boolean;
        logTransactions?: boolean;
      };

  // Performance tuning
  performance?: {
    maxBatchSize?: number;
    queryTimeout?: number;
    maxConnections?: number;
  };
}

export type TransactionIsolation =
  | 'read_uncommitted'
  | 'read_committed'
  | 'repeatable_read'
  | 'serializable';

// ============================================================================
// Library Integration Types
// ============================================================================

export interface LibraryOptions {
  namespace?: string;
  schema?: TableSchemaMap;
  validateSchema?: boolean;
  autoMigrate?: boolean;
}

export interface AdapterContext {
  // Configuration from library
  options: LibraryOptions;

  // Schema for this library's tables
  schema: TableSchemaMap;

  // Helper functions
  getModelName: (model: string) => string;
  getFieldName: (params: { model: string; field: string }) => string;
  getDefaultModelName: (model: string) => string;
  getDefaultFieldName: (params: { model: string; field: string }) => string;

  // Data transformers
  transformInput: (data: any, model: string, action: 'create' | 'update') => Promise<any>;
  transformOutput: (data: any, model: string) => Promise<any>;

  // Logging
  log: Logger;
}

export interface Logger {
  debug: (message: string, ...args: any[]) => void;
  info: (message: string, ...args: any[]) => void;
  warn: (message: string, ...args: any[]) => void;
  error: (message: string, ...args: any[]) => void;
}

// ============================================================================
// Adapter Implementation Types
// ============================================================================

/** Operations an implementation supplies to the adapter factory. */
export interface AdapterImplementation extends Pick<Adapter,
  | 'create' | 'findOne' | 'findMany' | 'update' | 'delete'
  | 'createMany' | 'updateMany' | 'deleteMany' | 'upsert' | 'count'
  | 'transaction' | 'initialize' | 'isHealthy' | 'close'
  | 'getSchemaVersion' | 'setSchemaVersion' | 'validateSchema' | 'createSchema'
  | 'inspectSqliteModel' | 'findRelatedPage' | 'findRelatedPageInNamespace'
> {}

export interface AdapterFactoryOptions {
  config: AdapterFactoryConfig;
  adapter: (context: AdapterContext) => AdapterImplementation;
}

// ============================================================================
// Internal CRUD Types (bypasses ORM schema resolution)
// ============================================================================

export interface InternalColumnDef {
  name: string;
  type: 'text' | 'integer';
  primaryKey?: boolean;
}

export type InternalCrudOperator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in';

export interface InternalWhereClause {
  field: string;
  op: InternalCrudOperator;
  value: unknown;
}

export interface InternalCrud {
  /** Ensure an internal table exists (CREATE TABLE IF NOT EXISTS) */
  ensureTable(name: string, columns: InternalColumnDef[]): Promise<void>;

  /** Create a record in an internal table */
  create(
    table: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;

  /** Find one record in an internal table */
  findOne(
    table: string,
    where: InternalWhereClause[],
  ): Promise<Record<string, unknown> | null>;

  /** Find many records in an internal table */
  findMany(
    table: string,
    where: InternalWhereClause[],
    opts?: { orderBy?: string; limit?: number },
  ): Promise<Record<string, unknown>[]>;

  /** Update records matching where clause */
  update(
    table: string,
    where: InternalWhereClause[],
    data: Record<string, unknown>,
  ): Promise<number>;

  /** Delete records matching where clause */
  delete(
    table: string,
    where: InternalWhereClause[],
  ): Promise<number>;

  /** EXE-018: Optional batch create for change-tracking performance */
  createMany?(
    table: string,
    data: Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]>;
}

// ============================================================================
// Raw SQL (bypasses ORM schema resolution and namespaces)
// ============================================================================

export type RawSqlValue = string | number | null;

/**
 * Runs one statement as written. Each `?` marks a positional parameter and is
 * rendered for the dialect (`$n` on Postgres), so the text must contain no
 * other `?`. Identifiers are not mapped and namespaces are not applied.
 */
export interface RawSqlExecutor {
  readonly dialect: 'postgres' | 'mysql' | 'sqlite';
  /** Runs a statement that returns rows (`SELECT`, `… RETURNING`). */
  query(sql: string, params?: readonly RawSqlValue[]): Promise<Record<string, unknown>[]>;
  /** Runs a statement without a result set, such as DDL. */
  execute(sql: string, params?: readonly RawSqlValue[]): Promise<void>;
}

// ============================================================================
// KV Store Adapter (for middleware/caching use cases)
// ============================================================================

export interface KVStoreAdapter {
  get(key: string): Promise<string | null>;
  set(input: { key: string; value: string; ttlSeconds?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  incr?(input: { key: string; by?: number; ttlSeconds?: number }): Promise<{ value: number }>;
}

export interface KVStoreAdapterFactory<TConfig = unknown> {
  (config: TConfig): KVStoreAdapter;
}

export interface ConditionalKVSetResult {
  inserted: boolean;
  existing?: string;
}

/** KV store with atomic conditional writes for ownership and directory claims. */
export interface ConditionalKVStoreAdapter extends KVStoreAdapter {
  setIfAbsent(input: {
    key: string;
    value: string;
    ttlSeconds?: number;
  }): Promise<ConditionalKVSetResult>;
  compareAndSet?(input: {
    key: string;
    expected: string | null;
    value: string;
    ttlSeconds?: number;
  }): Promise<{ updated: boolean; existing?: string }>;
}

export interface ConditionalKVStoreAdapterFactory<TConfig = unknown> {
  (config: TConfig): ConditionalKVStoreAdapter;
}

/** Atomic KV store with conditional writes and counters. */
export interface AtomicKVStoreAdapter extends ConditionalKVStoreAdapter {
  incr(input: { key: string; by?: number; ttlSeconds?: number }): Promise<{ value: number }>;
  /**
   * Adds `by` in one atomic step only when the new total is at most `max`.
   * Otherwise changes nothing, expiry included. `value` is the total afterwards,
   * 0 for an absent counter. `by` is a positive safe integer; `max` and the
   * stored count are non-negative ones. A store that cannot do this in one step
   * must leave the method out, so callers can tell.
   */
  incrIfAtMost?(input: {
    key: string;
    by: number;
    max: number;
    ttlSeconds?: number;
  }): Promise<{ applied: boolean; value: number }>;
  isHealthy?(): Promise<boolean>;
  close?(): Promise<void>;
}

export interface AtomicKVStoreAdapterFactory<TConfig = unknown> {
  (config: TConfig): AtomicKVStoreAdapter;
}

export interface IndexedDirectoryRecord {
  key: string;
  value: string;
  indexes?: Record<string, string | readonly string[] | null | undefined>;
  ttlSeconds?: number;
}

export interface IndexedDirectoryQuery {
  index: string;
  value: string;
  limit?: number;
  cursor?: string;
}

export interface IndexedDirectoryQueryResult {
  records: IndexedDirectoryRecord[];
  cursor?: string;
}

/** Directory store with adapter-owned secondary indexes for global lookup tables. */
export interface IndexedDirectoryStoreAdapter {
  get(key: string): Promise<IndexedDirectoryRecord | null>;
  put(record: IndexedDirectoryRecord): Promise<void>;
  putIfAbsent(record: IndexedDirectoryRecord): Promise<{
    inserted: boolean;
    existing?: IndexedDirectoryRecord;
  }>;
  update(record: IndexedDirectoryRecord): Promise<IndexedDirectoryRecord>;
  delete(key: string): Promise<void>;
  query(input: IndexedDirectoryQuery): Promise<IndexedDirectoryQueryResult>;
}

export interface IndexedDirectoryWriteStamp {
  /** Non-negative safe integer. Generation takes precedence over order. */
  generation: number;
  /** Non-negative safe integer, increasing within a generation. */
  order: number;
}

export interface FencedIndexedDirectoryMutation {
  /** Exact key used by get and the secondary indexes. */
  key: string;
  /** Stable owner of this storage key, including across generations. */
  scope: string;
  stamp: IndexedDirectoryWriteStamp;
  /**
   * Set only when no writer, fenced or not, used this key before this operation,
   * such as a freshly generated key. It spares the key a search for index entries
   * from before the fence. Ignored when the key already has a record or a fence.
   */
  newKey?: boolean;
  /** Upsert this record, or delete when null. A record must use the exact key above. */
  record: IndexedDirectoryRecord | null;
}

export type FencedIndexedDirectoryResult = 'applied' | 'replayed' | 'stale';

/** Opt-in to fenced writes after coordinating all writers of the affected keys. */
export interface FencedIndexedDirectoryStoreAdapter extends IndexedDirectoryStoreAdapter {
  /**
   * Bind the key to its scope on first use, then atomically apply newer stamps.
   * The current stamp replays without effects. An older stamp or different scope
   * is stale. A stamp identifies one immutable operation within a key and scope.
   */
  mutateFenced(input: FencedIndexedDirectoryMutation): Promise<FencedIndexedDirectoryResult>;
}

export interface IndexedDirectoryStoreAdapterFactory<TConfig = unknown> {
  (config: TConfig): IndexedDirectoryStoreAdapter;
}

export type StoreProvisioningProvider =
  | 'postgres'
  | 'mysql'
  | 'sqlite'
  | 'dynamodb'
  | 'cloudflare-do'
  | 'redis'
  | 'memory'
  | (string & {});

export interface StoreProvisioningResource {
  type: string;
  name: string;
  [key: string]: unknown;
}

export interface StoreProvisioningPlan {
  id?: string;
  provider: StoreProvisioningProvider;
  resources: StoreProvisioningResource[];
  notes?: string[];
}

export interface ProvisionableStoreAdapter {
  getProvisioningPlan?(): StoreProvisioningPlan | StoreProvisioningPlan[];
}

// ============================================================================
// Runtime Stores
// ============================================================================

export interface AtomicStoreAdapter extends KVStoreAdapter {
  incr(input: { key: string; by?: number; ttlSeconds?: number }): Promise<{ value: number }>;
  isHealthy?(): Promise<boolean>;
  close?(): Promise<void>;
}

export interface RuntimeStores {
  kv?: KVStoreAdapter;
  atomicKv?: AtomicKVStoreAdapter;
  directory?: IndexedDirectoryStoreAdapter;
}

export interface AtomicStoreAdapterFactory<TConfig = unknown> {
  (config: TConfig): AtomicStoreAdapter;
}

// ============================================================================
// Redis Adapter (for atomic operations, caching, rate limiting)
// ============================================================================

/**
 * Redis adapter interface supporting atomic operations.
 * Compatible with Redis, Valkey, and other Redis-compatible implementations.
 */
export interface RedisAdapter {
  /** Atomic increment operation - returns new value */
  incr(key: string, by?: number): Promise<number>;

  /** Get current value */
  get(key: string): Promise<string | null>;

  /** Set value with optional TTL */
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;

  /** Delete key */
  del(key: string): Promise<void>;

  /** Check if adapter is healthy */
  isHealthy(): Promise<boolean>;

  /** Close connection */
  close(): Promise<void>;
}

export interface RedisAdapterFactory<TConfig = unknown> {
  (config: TConfig): RedisAdapter;
}

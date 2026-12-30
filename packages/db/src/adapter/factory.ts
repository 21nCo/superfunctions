/**
 * Adapter factory for creating and wrapping adapters
 */

import type { FindRelatedPageParams, RelatedPageScope } from './related-page.js';
import { mergeCapabilities } from './capabilities.js';
import { carryDeleteReturningScopes } from './delete-returning-scope.js';
import { OperationNotSupportedError } from './errors.js';
import { assertIcontainsClause, ICONTAINS, rejectIcontainsInDeleteReturning } from './icontains.js';
import {
  assertJsonArrayMembershipValue,
  JSON_ARRAY_CONTAINS_ANY,
  rejectJsonArrayMembershipInDeleteReturning,
} from './json-array-membership.js';
import type {
  Adapter,
  AdapterFactoryConfig,
  AdapterFactoryOptions,
  AdapterContext,
  AdapterImplementation,
  DeleteManyParams,
  FindManyParams,
  LibraryOptions,
  Logger,
  OrderBy,
  TransactionAdapter,
  UpsertParams,
  WhereNode,
} from './types.js';
import { assertNoWhereGroups, isWhereGroup, listSupportedWhereClauses, MAX_WHERE_GROUP_DEPTH } from './where-groups.js';
import {  NamespaceManager } from '../utils/namespace.js';
import {
  registerAdapterCodecs,
  resolveBooleanStorage,
  transformRecordForRuntime,
  transformRecordForStorage,
  transformWhereForStorage,
  validateExactText,
  validateExactTextWhere,
} from './schema-codecs.js';

/**
 * Create an adapter factory that wraps adapter implementations with
 * automatic features like namespacing, transformations, and logging
 */
export function createAdapterFactory(
  options: AdapterFactoryOptions
): (libraryOptions: LibraryOptions) => Adapter {
  const { config, adapter: createAdapter } = options;

  return (libraryOptions: LibraryOptions): Adapter => {
    // Build context for the adapter
    const context = buildAdapterContext(config, libraryOptions);

    // Create the implementation
    const implementation = createAdapter(context);

    // Wrap with factory enhancements
    return registerAdapterCodecs(wrapAdapter(implementation, context, config), context.schema);
  };
}

/** Apply the factory's predicate and output transformations to a transaction-bound delete. */
export function wrapDeleteManyReturning(
  context: AdapterContext,
  execute: (params: DeleteManyParams) => Promise<unknown[]>,
): NonNullable<TransactionAdapter['deleteManyReturning']> {
  return async (params) => {
    const where: WhereNode[] | undefined = params.where;
    assertNoWhereGroups(where, 'deleteManyReturning');
    logQuery(context, 'deleteManyReturning', params);
    rejectJsonArrayMembershipInDeleteReturning(where);
    rejectIcontainsInDeleteReturning(where);
    validateExactTextWhere(where);
    for (const { operator, value } of where ?? []) {
      // An empty list would be invalid SQL or match every row, and a gap would bind no value.
      if ((operator === 'in' || operator === 'not_in') && Array.isArray(value)
        && (value.length === 0 || Array.from(value.keys()).some((index) => !Object.prototype.hasOwnProperty.call(value, index)))) {
        throw new TypeError(`deleteManyReturning ${operator} requires a non-empty list without gaps`);
      }
    }
    const rows = await execute(carryDeleteReturningScopes(params, {
      ...params,
      where: transformWhereForStorage(context.schema, params.model, params.where) ?? params.where,
    }));
    return Promise.all(rows.map((row) => context.transformOutput(row, params.model)));
  };
}

/**
 * Build adapter context with helper functions and configuration
 */
function buildAdapterContext(
  config: AdapterFactoryConfig,
  libraryOptions: LibraryOptions
): AdapterContext {
  const namespace = libraryOptions.namespace ?? 'default';
  const schema = resolveBooleanStorage(libraryOptions.schema ?? {}, mergeCapabilities(config.capabilities ?? {}).types.booleans);

  // Create namespace manager
  const namespaceManager = new NamespaceManager({
    enabled: config.namespace?.enabled ?? false,
    separator: config.namespace?.separator ?? '_',
    prefix: config.namespace?.prefix,
    schemaSupport: config.namespace?.schemaSupport ?? false,
  });

  // Logger setup
  const logger: Logger = createLogger(config.debug);

  return {
    options: libraryOptions,
    schema,

    // Model name helpers
    getModelName: (model: string) => {
      const tableName = config.usePlural ? pluralize(model) : model;
      return namespaceManager.isEnabled()
        ? namespaceManager.apply(namespace, tableName)
        : tableName;
    },

    getDefaultModelName: (model: string) => {
      return config.usePlural ? pluralize(model) : model;
    },

    // Field name helpers
    getFieldName: ({ model, field }) => {
      const fieldSchema = Object.prototype.hasOwnProperty.call(schema, model) ? schema[model]?.fields[field] : undefined;
      return fieldSchema?.fieldName ?? field;
    },

    getDefaultFieldName: ({ field }) => {
      return field;
    },

    // Data transformers
    transformInput: async (data, _model, action) => {
      let transformed = { ...data };

      // Apply key mapping (e.g., id -> _id for MongoDB)
      if (config.mapKeysInput) {
        for (const [from, to] of Object.entries(config.mapKeysInput)) {
          if (from in transformed) {
            transformed[to] = transformed[from];
            delete transformed[from];
          }
        }
      }

      // Custom ID generation
      if (
        action === 'create' &&
        config.customIdGenerator &&
        !config.disableIdGeneration &&
        !transformed.id
      ) {
        transformed.id = config.customIdGenerator();
      }

      return transformRecordForStorage(schema, _model, transformed);
    },

    transformOutput: async (data, _model) => {
      if (!data) return data;

      let transformed = { ...data };

      // Apply key mapping (e.g., _id -> id for MongoDB)
      if (config.mapKeysOutput) {
        for (const [from, to] of Object.entries(config.mapKeysOutput)) {
          if (from in transformed) {
            transformed[to] = transformed[from];
            delete transformed[from];
          }
        }
      }

      return transformRecordForRuntime(schema, _model, transformed);
    },

    log: logger,
  };
}

/**
 * Wrap adapter implementation with factory enhancements
 */
function wrapAdapter(
  implementation: AdapterImplementation,
  context: AdapterContext,
  config: AdapterFactoryConfig
): Adapter {
  const capabilities = mergeCapabilities(config.capabilities ?? {});

  function prepareWhere<T extends WhereNode[] | undefined>(model: string, where: T, upsert = false): T {
    for (const clause of listSupportedWhereClauses(where, { id: config.adapterId, capabilities })) {
      if (clause.operator === JSON_ARRAY_CONTAINS_ANY) {
        // Conflict updates in SQL ignore the filter, so upsert never accepts it.
        if (upsert || !capabilities.operations.jsonArrayMembership) {
          throw new OperationNotSupportedError(
            upsert ? `upsert with ${JSON_ARRAY_CONTAINS_ANY}` : JSON_ARRAY_CONTAINS_ANY,
            config.adapterId,
          );
        }
        assertJsonArrayMembershipValue(clause.field, clause.value);
        continue;
      }
      if (clause.operator === ICONTAINS) {
        assertIcontainsClause(
          clause, { id: config.adapterId, supported: capabilities.operations.caseInsensitiveContains }, upsert,
        );
        continue;
      }
      if (clause.operator !== 'eq_exact') continue;
      if (upsert || !capabilities.operations.exactStringEquality) {
        throw new OperationNotSupportedError(upsert ? 'upsert with eq_exact' : 'eq_exact', config.adapterId);
      }
      validateExactText(clause.value);
    }
    return (transformWhereForStorage(context.schema, model, where) ?? where) as T;
  }

  function assertNullPlacement(orderBy: OrderBy[] | undefined): void {
    for (const { field, nulls } of orderBy ?? []) {
      if (nulls === undefined) continue;
      if (!capabilities.operations.orderNullPlacement) {
        throw new OperationNotSupportedError('orderBy nulls', config.adapterId);
      }
      if (nulls !== 'first' && nulls !== 'last') {
        throw new TypeError(`orderBy nulls for field "${field}" must be 'first' or 'last'`);
      }
    }
  }

  return {
    // Metadata
    id: config.adapterId,
    name: config.adapterName ?? config.adapterId,
    version: '1.0.0',
    capabilities,

    // CRUD operations with transformation
    async create(params) {
      logQuery(context, 'create', params);
      const transformed = await context.transformInput(params.data, params.model, 'create');
      const result = await implementation.create({ ...params, data: transformed });
      return context.transformOutput(result, params.model);
    },

    async findOne(params) {
      logQuery(context, 'findOne', params);
      const result = await implementation.findOne({
        ...params,
        where: prepareWhere(params.model, params.where),
      });
      return result ? context.transformOutput(result, params.model) : null;
    },

    async findMany(params) {
      logQuery(context, 'findMany', params);
      assertNullPlacement(params.orderBy);
      const results = await implementation.findMany({
        ...params,
        where: prepareWhere(params.model, params.where),
      });
      return Promise.all(results.map((r) => context.transformOutput(r, params.model)));
    },

    ...(implementation.findRelatedPage && {
      async findRelatedPage<T>(params: FindRelatedPageParams) {
        const result = await implementation.findRelatedPage!<T>(params);
        return { ...result, rows: await Promise.all(result.rows.map(row => context.transformOutput(row, params.model))) };
      },
    }),
    ...(implementation.findRelatedPageInNamespace && {
      async findRelatedPageInNamespace<T>(params: FindRelatedPageParams, scope: RelatedPageScope) {
        const result = await implementation.findRelatedPageInNamespace!<T>(params, scope);
        return { ...result, rows: await Promise.all(result.rows.map(row => context.transformOutput(row, params.model))) };
      },
    }),

    async update(params) {
      logQuery(context, 'update', params);
      const transformed = await context.transformInput(params.data, params.model, 'update');
      const result = await implementation.update({
        ...params,
        where: prepareWhere(params.model, params.where),
        data: transformed,
      });
      return context.transformOutput(result, params.model);
    },

    async delete(params) {
      logQuery(context, 'delete', params);
      return implementation.delete({
        ...params,
        where: prepareWhere(params.model, params.where),
      });
    },

    // Batch operations
    async createMany(params) {
      logQuery(context, 'createMany', params);
      const transformed = await Promise.all(
        params.data.map((d) => context.transformInput(d, params.model, 'create'))
      );
      const results = await implementation.createMany({ ...params, data: transformed });
      return Promise.all(results.map((r) => context.transformOutput(r, params.model)));
    },

    async updateMany(params) {
      logQuery(context, 'updateMany', params);
      const transformed = await context.transformInput(params.data, params.model, 'update');
      return implementation.updateMany({
        ...params,
        where: prepareWhere(params.model, params.where),
        data: transformed,
      });
    },

    async deleteMany(params) {
      logQuery(context, 'deleteMany', params);
      return implementation.deleteMany({
        ...params,
        where: prepareWhere(params.model, params.where),
      });
    },

    // Advanced operations
    async upsert(params) {
      logQuery(context, 'upsert', params);
      const transformedCreate = await context.transformInput(
        params.create,
        params.model,
        'create'
      );
      const transformedUpdate = await context.transformInput(
        params.update,
        params.model,
        'update'
      );
      const result = await implementation.upsert({
        ...params,
        where: prepareWhere(params.model, params.where, true),
        create: transformedCreate,
        update: transformedUpdate,
      });
      return context.transformOutput(result, params.model);
    },

    async count(params) {
      logQuery(context, 'count', params);
      return implementation.count({
        ...params,
        where: prepareWhere(params.model, params.where),
      });
    },

    // Transaction support
    async transaction(callback, options) {
      context.log.debug('transaction');
      if ((options?.signal !== undefined || options?.commitDeadlineMs !== undefined) &&
          !capabilities.transactions.postgresTransaction) {
        throw new OperationNotSupportedError('PostgreSQL commit control', config.adapterId);
      }
      if (options && (!capabilities.transactions.configurableIsolation || !capabilities.transactions.isolation?.includes(options.isolationLevel))) {
        throw new Error(`Requested transaction isolation is unsupported: ${options.isolationLevel}`);
      }
      return implementation.transaction(callback, options);
    },

    // Lifecycle
    async initialize() {
      context.log.info('Initializing adapter');
      return implementation.initialize();
    },

    async isHealthy() {
      return implementation.isHealthy();
    },

    async close() {
      context.log.info('Closing adapter');
      return implementation.close();
    },

    // Schema management
    async getSchemaVersion(namespace: string) {
      return implementation.getSchemaVersion(namespace);
    },

    async setSchemaVersion(namespace: string, version: number) {
      return implementation.setSchemaVersion(namespace, version);
    },

    async validateSchema(schema) {
      return implementation.validateSchema(schema);
    },

    // Optional schema creation
    createSchema: implementation.createSchema
      ? async (params) => implementation.createSchema!(params)
      : undefined,
    ...(implementation.inspectSqliteModel && {
      inspectSqliteModel: implementation.inspectSqliteModel.bind(implementation),
    }),

    // Internal CRUD placeholder — overridden by each adapter via Object.assign
    internal: {
      ensureTable: async () => { throw new Error('InternalCrud not implemented by this adapter'); },
      create: async () => { throw new Error('InternalCrud not implemented by this adapter'); },
      findOne: async () => { throw new Error('InternalCrud not implemented by this adapter'); },
      findMany: async () => { throw new Error('InternalCrud not implemented by this adapter'); },
      update: async () => { throw new Error('InternalCrud not implemented by this adapter'); },
      delete: async () => { throw new Error('InternalCrud not implemented by this adapter'); },
    } as any,
  };
}

const noop = () => {};

type LoggedQueryParams = Pick<FindManyParams, 'model' | 'select' | 'join' | 'orderBy' | 'limit' | 'offset'>
  & Pick<UpsertParams, 'conflictTarget'>
  & { where?: WhereNode[]; data?: Record<string, unknown> | Record<string, unknown>[] }
  & Partial<Record<'create' | 'update', Record<string, unknown>>>;

/**
 * Logs the shape of a query. Record and filter values stay out, because they
 * can be secrets such as password hashes and session token hashes. So does the
 * namespace, which can name a tenant.
 */
function logQuery(context: AdapterContext, operation: string, params: LoggedQueryParams): void {
  if (context.log.debug === noop) return;
  const { model, select, join, orderBy, limit, offset, conflictTarget, where, data, create, update } = params;
  const query = {
    model,
    select,
    join,
    orderBy,
    limit,
    offset,
    conflictTarget,
    where: where && describeWhere(where),
    rows: Array.isArray(data) ? data.length : undefined,
    data: data && fieldNames(data),
    create: create && fieldNames(create),
    update: update && fieldNames(update),
  };
  context.log.debug(operation, Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined)));
}

function fieldNames(data: Record<string, unknown> | Record<string, unknown>[]): string[] {
  return [...new Set((Array.isArray(data) ? data : [data]).flatMap((record) => Object.keys(record)))];
}

/** Strings such as `userId eq`. Groups nested deeper than any query may be are left out. */
function describeWhere(where: WhereNode[], depth = 0): unknown[] {
  return where.map((node) => {
    if (!isWhereGroup(node)) return `${node.connector === 'OR' ? 'OR ' : ''}${node.field} ${node.operator}`;
    const nested = depth < MAX_WHERE_GROUP_DEPTH && Array.isArray(node.clauses);
    return { [node.group]: nested ? describeWhere(node.clauses, depth + 1) : '...' };
  });
}

/**
 * Create logger based on debug configuration
 */
function createLogger(
  debug?: boolean | { logQueries?: boolean; logResults?: boolean; logTransactions?: boolean }
): Logger {
  const isDebug = typeof debug === 'boolean' ? debug : debug?.logQueries ?? false;

  if (!isDebug) {
    return {
      debug: noop,
      info: noop,
      warn: console.warn.bind(console),
      error: console.error.bind(console),
    };
  }

  return {
    debug: console.debug.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
}

/**
 * Simple pluralize helper
 */
function pluralize(word: string): string {
  if (word.endsWith('y') && !word.endsWith('ay') && !word.endsWith('ey') && !word.endsWith('oy') && !word.endsWith('uy')) {
    return word.slice(0, -1) + 'ies';
  }
  if (word.endsWith('s') || word.endsWith('x') || word.endsWith('z') || word.endsWith('ch') || word.endsWith('sh')) {
    return word + 'es';
  }
  return word + 's';
}

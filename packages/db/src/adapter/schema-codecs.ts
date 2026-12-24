import type {
  Adapter,
  AdapterSchemaInput,
  CountParams,
  CreateSchemaParams,
  CreateManyParams,
  CreateParams,
  DateFieldStorageType,
  DateFieldValueType,
  DeleteManyParams,
  DeleteParams,
  FieldSchema,
  FindManyParams,
  FindOneParams,
  TableSchemaMap,
  TableSchema,
  TransactionAdapter,
  UpdateManyParams,
  UpdateParams,
  UpsertParams,
  WhereClause,
  WhereNode,
} from "./types.js";
import { mergeCapabilities } from "./capabilities.js";
import { carryDeleteReturningScopes } from "./delete-returning-scope.js";
import { OperationNotSupportedError } from "./errors.js";
import {
  assertJsonArrayMembershipValue,
  JSON_ARRAY_CONTAINS_ANY,
  rejectJsonArrayMembershipInDeleteReturning,
} from "./json-array-membership.js";
import { assertIcontainsClause, DECLARED_TEXT, ICONTAINS, MATCHES_NOTHING, rejectIcontainsInDeleteReturning } from "./icontains.js";
import { listSupportedWhereClauses, mapWhereClauses } from "./where-groups.js";
import type { FindRelatedPageParams, RelatedPageFilter } from "./related-page.js";

export function validateExactText(value: unknown): void {
  // UTF-8 drivers can replace an unpaired surrogate with U+FFFD.
  if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) {
    throw new TypeError('eq_exact requires a well-formed string');
  }
}

export function validateExactTextWhere(where: WhereClause[] | undefined): void {
  for (const clause of where ?? []) {
    if (clause.operator === 'eq_exact') validateExactText(clause.value);
  }
}

// Tracks codec ownership so wrapping an already-configured adapter never encodes JSON twice.
const codecSchemas = new WeakMap<object, TableSchemaMap>();
const codecSchemaKey = Symbol.for("@superfunctions/db/schema-codecs");
function registeredSchema(adapter: object): TableSchemaMap | undefined {
  return codecSchemas.get(adapter) ?? (adapter as { [codecSchemaKey]?: TableSchemaMap })[codecSchemaKey];
}
export function registerAdapterCodecs<T extends object>(adapter: T, schema: TableSchemaMap): T {
  codecSchemas.set(adapter, schema);
  Object.defineProperty(adapter, codecSchemaKey, { value: schema, configurable: true });
  return adapter;
}
/** Preserve codecs already applied by a delegating adapter's underlying methods. */
export function inheritAdapterCodecs<T extends object>(source: object, target: T): T {
  const schema = registeredSchema(source);
  return schema ? registerAdapterCodecs(target, schema) : target;
}
function unhandledCodecSchema(adapter: object, schema: TableSchemaMap): TableSchemaMap {
  const existing = registeredSchema(adapter);
  if (!existing) return schema;
  return Object.fromEntries(Object.entries(schema).map(([model, table]) => [model, {
    ...table, fields: Object.fromEntries(Object.entries(table.fields).map(([name, field]) => [name,
      field.type === "json" && field.jsonStorageType === "json-text" && existing[model]?.fields[name]?.jsonStorageType === "json-text"
        ? { ...field, jsonStorageType: "native" as const }
        : field.type === "boolean" && field.booleanStorageType === "integer" && existing[model]?.fields[name]?.booleanStorageType === "integer"
          ? { ...field, booleanStorageType: "native" as const } : field,
    ])),
  }]));
}
function combinedCodecSchema(adapter: object, schema: TableSchemaMap): TableSchemaMap {
  const existing = registeredSchema(adapter) ?? {};
  const combined = { ...existing };
  for (const [model, table] of Object.entries(schema)) {
    const fields = { ...existing[model]?.fields, ...table.fields };
    for (const [name, field] of Object.entries(existing[model]?.fields ?? {})) {
      // Delegating wrappers cannot disable codecs already active underneath.
      if ((field.type === "json" && field.jsonStorageType === "json-text") ||
          (field.type === "boolean" && field.booleanStorageType === "integer")) fields[name] = field;
    }
    combined[model] = { ...table, fields };
  }
  return combined;
}

/** Resolve declared booleans without converting arbitrary numeric or JSON values. */
export function resolveBooleanStorage(schema: TableSchemaMap, nativeBooleans: boolean): TableSchemaMap {
  return Object.fromEntries(Object.entries(schema).map(([model, table]) => [model, {
    ...table, fields: Object.fromEntries(Object.entries(table.fields).map(([name, field]) => [name,
      field.type === "boolean" && !field.booleanStorageType
        ? { ...field, booleanStorageType: nativeBooleans ? "native" as const : "integer" as const } : field,
    ])),
  }]));
}

export function normalizeAdapterSchema(
  input: AdapterSchemaInput | undefined,
): TableSchemaMap {
  if (!input) {
    return {};
  }

  if (Array.isArray(input)) {
    return Object.fromEntries(
      input.map((table) => [readSchemaModelName(table), table]),
    );
  }

  const maybeSchemaDefinition = input as { schemas?: unknown };
  if (Array.isArray(maybeSchemaDefinition.schemas)) {
    return Object.fromEntries(
      maybeSchemaDefinition.schemas.map((table) => [
        readSchemaModelName(table),
        table,
      ]),
    );
  }

  return input as TableSchemaMap;
}

export function transformRecordForStorage<T>(
  schema: TableSchemaMap,
  model: string,
  record: T,
): T {
  return transformRecord(schema, model, record, "storage");
}

export function transformRecordForRuntime<T>(
  schema: TableSchemaMap,
  model: string,
  record: T,
): T {
  return transformRecord(schema, model, record, "runtime");
}

export function transformWhereForStorage(
  schema: TableSchemaMap,
  model: string,
  where: WhereClause[] | undefined,
): WhereClause[] | undefined;
export function transformWhereForStorage(
  schema: TableSchemaMap,
  model: string,
  where: WhereNode[] | undefined,
): WhereNode[] | undefined;
export function transformWhereForStorage(
  schema: TableSchemaMap,
  model: string,
  where: WhereNode[] | undefined,
): WhereNode[] | undefined {
  const table = Object.prototype.hasOwnProperty.call(schema, model) ? schema[model] : undefined;
  if (!table || !where?.length) {
    return where;
  }

  return mapWhereClauses(where, (clause) => {
    const field = table.fields[clause.field];
    if (clause.operator === ICONTAINS && !Object.prototype.hasOwnProperty.call(table.fields, clause.field)) {
      // Another spelling, such as "books.addedAt", can reach a declared field without its type being checked.
      throw new TypeError(`icontains requires a field declared in the schema: ${model}.${clause.field}`);
    }
    if (clause.operator === JSON_ARRAY_CONTAINS_ANY) {
      if (field?.type === "json" && field.jsonStorageType === "json-text") {
        throw new TypeError(`${model}.${clause.field} does not support ${clause.operator} for JSON text`);
      }
      // The value is a list of element strings, never a stored field value to encode.
      return clause;
    }
    if (clause.operator === 'eq_exact') {
      if (field && field.type !== 'string') {
        throw new TypeError(`eq_exact requires a text field: ${model}.${clause.field}`);
      }
      return clause;
    }
    const jsonText = field?.type === "json" && field.jsonStorageType === "json-text";
    if (jsonText && !["eq", "ne", "in", "not_in"].includes(clause.operator)) {
      throw new TypeError(`${model}.${clause.field} does not support ${clause.operator} for JSON text`);
    }
    if (clause.operator === ICONTAINS) {
      // The value is search text, never a stored date or boolean to encode.
      return field.type === "string"
        ? Object.assign({ ...clause }, { [DECLARED_TEXT]: true as const })
        : { ...clause, value: MATCHES_NOTHING };
    }
    const integerBoolean = field?.type === "boolean" && field.booleanStorageType === "integer";
    if (!isDateField(field) && !jsonText && !integerBoolean) {
      return clause;
    }

    const convert = (value: unknown) => jsonText || integerBoolean
      ? transformRecordForStorage(schema, model, { [clause.field]: value })[clause.field]
      : convertDateForStorage(value, field, `${model}.${clause.field}`);
    const value =
      clause.operator === "in" || clause.operator === "not_in"
        ? readWhereArrayValue(clause.value, `${model}.${clause.field}`).map(
            convert,
          )
        : convert(clause.value);

    return {
      ...clause,
      value,
    };
  });
}

type RelatedPageMethods = Pick<Adapter, 'findRelatedPage' | 'findRelatedPageInNamespace'>;

function relatedPageCodec(adapter: RelatedPageMethods, schema: TableSchemaMap): RelatedPageMethods {
  function checkFilter(model: string, filter: RelatedPageFilter | undefined) {
    const fields = Object.prototype.hasOwnProperty.call(schema, model) ? schema[model].fields : undefined;
    if (filter?.some(group => group.some(({ field, value }) =>
      typeof value === 'boolean' && fields?.[field]?.booleanStorageType === 'integer'))) {
      throw new OperationNotSupportedError('findRelatedPage requires the integer boolean codec at adapter construction', model);
    }
  }
  function checkCodecs(params: FindRelatedPageParams) {
    checkFilter(params.model, params.primary);
    if (params.related) checkFilter(params.related.model, params.related.where);
  }
  return {
    ...(adapter.findRelatedPage && {
      async findRelatedPage<T>(params: Parameters<NonNullable<Adapter['findRelatedPage']>>[0]) {
        checkCodecs(params);
        const result = await adapter.findRelatedPage!<T>(params);
        return { ...result, rows: result.rows.map(row => transformRecordForRuntime(schema, params.model, row)) };
      },
    }),
    ...(adapter.findRelatedPageInNamespace && {
      async findRelatedPageInNamespace<T>(...args: Parameters<NonNullable<Adapter['findRelatedPageInNamespace']>>) {
        checkCodecs(args[0]);
        const result = await adapter.findRelatedPageInNamespace!<T>(...args);
        return { ...result, rows: result.rows.map(row => transformRecordForRuntime(schema, args[0].model, row)) };
      },
    }),
  };
}

function wrapAdapterBaseWithSchema(
  adapter: (Adapter | TransactionAdapter) & Pick<TransactionAdapter, "deleteManyReturning">,
  schema: TableSchemaMap,
) {
  const { deleteManyReturning, ...source } = adapter;
  const executeDelete = typeof deleteManyReturning === "function"
    ? deleteManyReturning.bind(adapter)
    : undefined;
  // Report an unsupported membership or icontains filter as the adapter would, before the schema checks its fields.
  const storageWhere = (model: string, where: WhereNode[] | undefined, upsert = false) => {
    for (const clause of listSupportedWhereClauses(where, adapter)) {
      if (clause.operator === ICONTAINS) {
        assertIcontainsClause(
          clause, { id: adapter.id, supported: adapter.capabilities?.operations?.caseInsensitiveContains }, upsert,
        );
      }
      if (clause.operator !== JSON_ARRAY_CONTAINS_ANY) continue;
      if (upsert || !adapter.capabilities?.operations?.jsonArrayMembership) {
        throw new OperationNotSupportedError(
          upsert ? `upsert with ${JSON_ARRAY_CONTAINS_ANY}` : JSON_ARRAY_CONTAINS_ANY,
          adapter.id,
        );
      }
      assertJsonArrayMembershipValue(clause.field, clause.value);
    }
    return transformWhereForStorage(schema, model, where);
  };
  return {
    ...source,
    id: adapter.id,
    name: adapter.name,
    version: adapter.version,
    capabilities: adapter.capabilities,
    internal: adapter.internal,
    create: async <T = any>(params: CreateParams): Promise<T> =>
      transformRecordForRuntime(
        schema,
        params.model,
        await adapter.create<T>({
          ...params,
          data: transformRecordForStorage(schema, params.model, params.data),
        }),
      ),
    createMany: async <T = any>(params: CreateManyParams): Promise<T[]> =>
      (
        await adapter.createMany<T>({
          ...params,
          data: params.data.map((record) =>
            transformRecordForStorage(schema, params.model, record),
          ),
        })
      ).map((record) =>
        transformRecordForRuntime(schema, params.model, record),
      ),
    findOne: async <T = any>(params: FindOneParams): Promise<T | null> => {
      const result = await adapter.findOne<T>({
        ...params,
        where:
          storageWhere(params.model, params.where) ??
          params.where,
      });
      return result
        ? transformRecordForRuntime(schema, params.model, result)
        : null;
    },
    ...relatedPageCodec(adapter, schema),
    findMany: async <T = any>(params: FindManyParams): Promise<T[]> =>
      (
        await adapter.findMany<T>({
          ...params,
          where:
            storageWhere(params.model, params.where) ??
            params.where,
        })
      ).map((record) =>
        transformRecordForRuntime(schema, params.model, record),
      ),
    update: async <T = any>(params: UpdateParams): Promise<T> =>
      transformRecordForRuntime(
        schema,
        params.model,
        await adapter.update<T>({
          ...params,
          where:
            storageWhere(params.model, params.where) ??
            params.where,
          data: transformRecordForStorage(schema, params.model, params.data),
        }),
      ),
    updateMany: async (params: UpdateManyParams): Promise<number> =>
      adapter.updateMany({
        ...params,
        where:
          storageWhere(params.model, params.where) ??
          params.where,
        data: transformRecordForStorage(schema, params.model, params.data),
      }),
    delete: async (params: DeleteParams): Promise<void> =>
      adapter.delete({
        ...params,
        where:
          storageWhere(params.model, params.where) ??
          params.where,
      }),
    deleteMany: async (params: DeleteManyParams): Promise<number> =>
      adapter.deleteMany({
        ...params,
        where:
          storageWhere(params.model, params.where) ??
          params.where,
      }),
    ...(executeDelete && {
      async deleteManyReturning<T = any>(params: DeleteManyParams): Promise<T[]> {
        const clauses = listSupportedWhereClauses(params.where, adapter);
        rejectJsonArrayMembershipInDeleteReturning(clauses);
        rejectIcontainsInDeleteReturning(clauses);
        validateExactTextWhere(clauses);
        // An inner namespace wrapper turns the namespace into an exact-text predicate after these codecs run.
        if (params.namespace && clauses.some(({ operator }) => operator === 'eq_exact')) {
          validateExactText(params.namespace);
        }
        const rows = await executeDelete<T>(carryDeleteReturningScopes(params, {
          ...params,
          where: storageWhere(params.model, params.where) ?? params.where,
        }));
        return rows.map((row) => transformRecordForRuntime(schema, params.model, row));
      },
    }),
    upsert: async <T = any>(params: UpsertParams): Promise<T> =>
      transformRecordForRuntime(
        schema,
        params.model,
        await adapter.upsert<T>({
          ...params,
          where:
            storageWhere(params.model, params.where, true) ??
            params.where,
          create: transformRecordForStorage(
            schema,
            params.model,
            params.create,
          ),
          update: transformRecordForStorage(
            schema,
            params.model,
            params.update,
          ),
        }),
      ),
    count: async (params: CountParams): Promise<number> =>
      adapter.count({
        ...params,
        where: storageWhere(params.model, params.where),
      }),
    initialize: (): Promise<void> => adapter.initialize(),
    isHealthy: () => adapter.isHealthy(),
    getSchemaVersion: (namespace: string): Promise<number> =>
      adapter.getSchemaVersion(namespace),
    setSchemaVersion: (namespace: string, version: number): Promise<void> =>
      adapter.setSchemaVersion(namespace, version),
    validateSchema: (schemaToValidate: TableSchema) =>
      adapter.validateSchema(schemaToValidate),
    createSchema: adapter.createSchema
      ? (params: CreateSchemaParams) => adapter.createSchema!(params)
      : undefined,
  };
}

export function wrapWithSchema(
  adapter: Adapter,
  schemaInput: AdapterSchemaInput,
): Adapter;
export function wrapWithSchema(
  adapter: TransactionAdapter,
  schemaInput: AdapterSchemaInput,
): TransactionAdapter;
export function wrapWithSchema(
  adapter: Adapter | TransactionAdapter,
  schemaInput: AdapterSchemaInput,
): Adapter | TransactionAdapter {
  const requestedSchema = resolveBooleanStorage(normalizeAdapterSchema(schemaInput), mergeCapabilities(adapter.capabilities ?? {}).types.booleans);
  if (!("transaction" in adapter)) {
    return wrapTransactionWithSchema(adapter, requestedSchema);
  }
  const schema = unhandledCodecSchema(adapter, requestedSchema);

  return registerAdapterCodecs({
    ...wrapAdapterBaseWithSchema(adapter, schema),
    // Driver transactions can also expose the root-style transaction method.
    ...("commit" in adapter && typeof adapter.commit === "function" && { commit: adapter.commit.bind(adapter) }),
    ...("rollback" in adapter && typeof adapter.rollback === "function" && { rollback: adapter.rollback.bind(adapter) }),
    transaction: <R>(
      callback: (trx: TransactionAdapter) => Promise<R>,
      options?: Parameters<Adapter["transaction"]>[1],
    ): Promise<R> =>
      adapter.transaction((trx) =>
        callback(wrapTransactionWithSchema(trx, schema)),
        options,
      ),
    close: (): Promise<void> => adapter.close(),
  }, combinedCodecSchema(adapter, requestedSchema));
}

function readSchemaModelName(table: unknown): string {
  const modelName = (table as { modelName?: unknown })?.modelName;
  if (typeof modelName !== "string" || modelName.trim().length === 0) {
    throw new TypeError("Adapter schema table is missing a valid modelName");
  }
  return modelName;
}

function readWhereArrayValue(value: unknown, fieldPath: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(
      `${fieldPath} where value must be an array for in/not_in operators`,
    );
  }
  return value;
}

function wrapTransactionWithSchema(
  adapter: TransactionAdapter,
  requestedSchema: TableSchemaMap,
): TransactionAdapter {
  const schema = unhandledCodecSchema(adapter, requestedSchema);
  return registerAdapterCodecs({
    ...wrapAdapterBaseWithSchema(adapter, schema),
    commit: () => adapter.commit(),
    rollback: () => adapter.rollback(),
  }, combinedCodecSchema(adapter, requestedSchema));
}

function transformRecord<T>(
  schema: TableSchemaMap,
  model: string,
  record: T,
  direction: "storage" | "runtime",
): T {
  if (!record || typeof record !== "object" || record instanceof Date) {
    return record;
  }

  const table = Object.prototype.hasOwnProperty.call(schema, model) ? schema[model] : undefined;
  if (!table) {
    return record;
  }

  let changed = false;
  const next = { ...(record as Record<string, unknown>) };

  for (const [fieldName, field] of Object.entries(table.fields)) {
    if (!(fieldName in next)) continue;
    if (field.type === "json" && field.jsonStorageType === "json-text") {
      const value = next[fieldName];
      if (value !== null && value !== undefined) {
        try {
          if (direction === "storage") {
            const serialized = JSON.stringify(value);
            if (serialized === undefined) throw new Error("Unserializable JSON");
            next[fieldName] = serialized;
          } else {
            if (typeof value !== "string") throw new Error("Expected JSON text");
            next[fieldName] = JSON.parse(value);
          }
          changed = true;
        } catch { throw new TypeError(`${model}.${fieldName} contains invalid JSON ${direction === "storage" ? "value" : "text"}`); }
      }
      continue;
    }
    if (field.type === "boolean" && field.booleanStorageType === "integer") {
      const value = next[fieldName];
      if (value !== null && value !== undefined) {
        if (direction === "storage") {
          if (typeof value !== "boolean") throw new TypeError(`${model}.${fieldName} must be a boolean`);
          next[fieldName] = value ? 1 : 0;
        } else {
          // Safe-integer SQLite drivers (better-sqlite3 safeIntegers) return 0n/1n.
          if (value !== 0 && value !== 1 && value !== 0n && value !== 1n) throw new TypeError(`${model}.${fieldName} contains invalid boolean integer`);
          next[fieldName] = value === 1 || value === 1n;
        }
        changed = true;
      }
      continue;
    }
    if (!isDateField(field)) {
      continue;
    }

    const value = next[fieldName];
    const converted =
      direction === "storage"
        ? convertDateForStorage(value, field, `${model}.${fieldName}`)
        : convertDateForRuntime(value, field, `${model}.${fieldName}`);
    if (converted !== value) {
      next[fieldName] = converted;
      changed = true;
    }
  }

  return changed ? (next as T) : record;
}

function isDateField(field: FieldSchema | undefined): field is FieldSchema {
  return field?.type === "date" || field?.type === "datetime";
}

function convertDateForStorage(
  value: unknown,
  field: FieldSchema,
  fieldPath: string,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  switch (resolveDateStorageType(field)) {
    case "timestamp":
    case "timestamptz":
      return toDate(value, fieldPath);
    case "iso-text":
      return toIsoString(value, fieldPath);
    case "epoch-ms-integer":
    case "epoch-ms-bigint":
      return toEpochMs(value, fieldPath);
  }
}

function convertDateForRuntime(
  value: unknown,
  field: FieldSchema,
  fieldPath: string,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  switch (resolveDateValueType(field)) {
    case "date":
      return toDate(value, fieldPath);
    case "iso-string":
      return toIsoString(value, fieldPath);
    case "epoch-ms":
      return toEpochMs(value, fieldPath);
  }
}

function resolveDateValueType(field: FieldSchema): DateFieldValueType {
  return field.dateValueType ?? "date";
}

function resolveDateStorageType(field: FieldSchema): DateFieldStorageType {
  if (field.dateStorageType) {
    return field.dateStorageType;
  }

  switch (resolveDateValueType(field)) {
    case "date":
      return "timestamp";
    case "iso-string":
      return "iso-text";
    case "epoch-ms":
      return "epoch-ms-bigint";
  }
}

function toDate(value: unknown, fieldPath: string): Date {
  if (value instanceof Date) {
    assertValidDate(value, fieldPath);
    return value;
  }

  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    assertValidDate(date, fieldPath);
    return date;
  }

  throw new TypeError(
    `${fieldPath} must be a Date, ISO string, or epoch milliseconds`,
  );
}

function toIsoString(value: unknown, fieldPath: string): string {
  return toDate(value, fieldPath).toISOString();
}

function toEpochMs(value: unknown, fieldPath: string): number {
  if (typeof value === "number") {
    assertFiniteEpoch(value, fieldPath);
    return value;
  }

  const ms = toDate(value, fieldPath).getTime();
  assertFiniteEpoch(ms, fieldPath);
  return ms;
}

function assertValidDate(value: Date, fieldPath: string): void {
  assertFiniteEpoch(value.getTime(), fieldPath);
}

function assertFiniteEpoch(value: number, fieldPath: string): void {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${fieldPath} must be a valid date`);
  }
}

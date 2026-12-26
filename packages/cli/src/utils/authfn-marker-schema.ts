import { Buffer } from 'node:buffer';
import type { TableSchema } from '@superfunctions/db';
import type { PlacementIndexId } from '@superfunctions/project';
import type { DatabaseColumn, DatabaseTable } from './introspection.js';
import type { TableDiff } from './schema-diff.js';

export const OAUTH_TOKEN_MODEL = 'oauth_provider_tokens';
export const OAUTH_MARKER_COLUMN = 'placement_retired_index_id';
const INDEX_ID_LENGTH = 255;

export interface PostgresSchemaObject {
  kind: string;
  name: string;
  owner_table?: string | null;
  constraint_name?: string | null;
  constraint_type?: string | null;
  constraint_table?: string | null;
  complex_index?: boolean | null;
  replica_identity?: boolean | null;
  nulls_not_distinct?: boolean | null;
  parent_index?: string | null;
  type_only?: boolean;
}

export interface PostgresMarkerCatalog {
  schema: string;
  encoding: string;
  identifierLimit: number;
  table?: DatabaseTable;
  dependencies: Array<{ kind: string; name: string }>;
  objects: PostgresSchemaObject[];
}

export interface PostgresPlanClaim {
  kind: 'table' | 'index' | 'column';
  name: string;
  table: string;
  namespace: string;
  replaces?: boolean;
  constraint?: boolean;
  /** Physical key columns of an index claim. */
  columns?: readonly string[];
}

export interface PostgresRenderedPlan {
  plan: { namespace: string; changes: readonly TableDiff[] };
  tables: readonly TableSchema[];
}

export type { PlacementIndexId };

function assertPostgresIdentifier(identifier: string, limit: number): void {
  if (!identifier || identifier.includes('\0') || Buffer.byteLength(identifier) > limit) {
    throw new Error(`Cannot use PostgreSQL identifier ${JSON.stringify(identifier)} (limit ${limit} bytes). Correct the name and retry.`);
  }
}

const LINE_BREAK = /[\r\n\u2028\u2029]/;

/**
 * Generated SQL and Kysely comments repeat schema, table, column and index names on one line.
 * Refuse any such name that contains a line break so no part of it can become executable DDL.
 */
export function assertPostgresSingleLineIdentifiers(schema: string, plans: readonly PostgresRenderedPlan[]): void {
  const check = (kind: string, name: string, namespace?: string) => {
    if (!LINE_BREAK.test(name)) return;
    const display = JSON.stringify(name).replace(/[\u2028\u2029]/g, (c) => c === '\u2028' ? String.raw`\u2028` : String.raw`\u2029`);
    const plan = namespace ? ` in the ${namespace} migration plan` : '';
    throw new Error(`Cannot generate the PostgreSQL migration: ${kind} ${display}${plan} ` +
      'contains a line break (CR, LF, U+2028 or U+2029). Rename the object and retry.');
  };
  check('schema', schema);
  for (const { plan: { namespace, changes }, tables } of plans) {
    check('namespace', namespace);
    changes.forEach((diff) => {
      check('table', diff.tableName, namespace);
      const columns = [
        ...diff.missingColumns ?? [], ...diff.extraColumns ?? [], ...(diff.columnChanges ?? []).map(({ column }) => column),
      ];
      const indexes = [...diff.missingIndexes ?? [], ...diff.changedIndexes ?? [], ...diff.rebuiltIndexes ?? []];
      for (const index of indexes) {
        check('index', index.name, namespace);
        columns.push(...'columns' in index ? index.columns : [...index.current.columns, ...index.required.columns]);
      }
      for (const column of columns) check('column', `${diff.tableName}.${column}`, namespace);
    });
    // Names that only the library schema supplies, such as columns of a created table.
    tables.forEach((table) => {
      check('model', table.modelName, namespace);
      for (const [key, field] of Object.entries(table.fields)) check('column', `${table.modelName}.${field.fieldName ?? key}`, namespace);
      for (const index of table.indexes ?? []) check('index', index.name, namespace);
    });
  }
}

/**
 * Validate explicit table, index and column names in a batch scoped to one PostgreSQL schema.
 * Index claims on a token table in markerTables must not include the AuthFn retirement marker.
 */
export function assertPostgresPlanClaims(
  schema: string,
  identifierLimit: number,
  claims: readonly PostgresPlanClaim[],
  objects: readonly PostgresSchemaObject[],
  markerTables: ReadonlySet<string> = new Set(),
): void {
  const reserved = new Map<string, PostgresPlanClaim>();
  const byName = new Map<string, PostgresSchemaObject[]>();
  for (const object of objects) {
    const matching = byName.get(object.name);
    if (matching) matching.push(object);
    else byName.set(object.name, [object]);
  }
  const describe = ({ kind, name, table, namespace }: PostgresPlanClaim) => {
    const target = kind === 'column' ? `${schema}.${table}.${name}` : `${schema}.${name} for table ${schema}.${table}`;
    return `${kind} ${target} in the ${namespace} migration plan`;
  };
  claims.forEach((claim) => {
    const { name, table, replaces } = claim;
    assertPostgresIdentifier(name, identifierLimit);
    const qualified = `${schema}.${name}`;
    const key = JSON.stringify([claim.kind === 'column' ? table : null, name]);
    const previous = reserved.get(key);
    const refuse = (reason: string): never => {
      throw new Error(`Cannot plan ${describe(claim)}: ${reason}. Correct the PostgreSQL schema or migration plan and retry.`);
    };
    if (previous) refuse(`name is also claimed by ${describe(previous)}`);
    reserved.set(key, claim);
    if (claim.kind === 'column') return;
    if (claim.kind === 'index' && byName.get(table)?.some(({ kind }) => kind === 'partitioned table')) {
      refuse(`cannot verify generated indexes for partitioned table ${schema}.${table}`);
    }
    if (claim.kind === 'index' && markerTables.has(table) && claim.columns?.includes(OAUTH_MARKER_COLUMN)) {
      refuse(`index would depend on the AuthFn retirement marker ${schema}.${table}.${OAUTH_MARKER_COLUMN}`);
    }

    let foundReplacement = false;
    byName.get(name)?.forEach((object) => {
      if (object.type_only && claim.kind !== 'table') return;
      if (object.kind === 'constraint' && (!claim.constraint || object.owner_table !== table)) return;
      if (!replaces || object.kind !== 'index' || object.owner_table !== table) {
        const owner = object.owner_table ? ` on ${schema}.${object.owner_table}` : '';
        refuse(`name is occupied by ${object.kind} ${object.name}${owner}`);
      }
      foundReplacement = true;
      if (object.parent_index) refuse(`cannot replace index ${qualified} attached to partitioned index ${object.parent_index}`);
      if (object.replica_identity) refuse(`cannot replace replica identity index ${qualified}`);
      if (object.nulls_not_distinct) refuse(`cannot replace NULLS NOT DISTINCT index ${qualified}`);
      if (object.constraint_name) {
        const kind = object.constraint_type === 'f' ? 'foreign key' : 'constraint';
        refuse(`cannot replace index ${qualified} because ${kind} ${object.constraint_name} on ${object.constraint_table} depends on it`);
      }
      if (object.complex_index) refuse(`cannot verify the required definition of index ${qualified}`);
    });
    if (replaces && !foundReplacement) refuse(`cannot verify the current index ${qualified} for replacement`);
  });
}

function assertPostgresPlacementId(
  column: DatabaseColumn | undefined,
  indexId: PlacementIndexId | undefined, refuse: (reason: string) => never,
): void {
  assertPlacementId(indexId, refuse);
  if (typeof indexId === 'string' && column?.dataType === 'character varying' &&
      column.maxLength != null && [...indexId].length > column.maxLength) {
    refuse(`credentialPlacement.indexId exceeds the marker capacity of ${column.maxLength} characters`);
  }
}

/** Refuse a configured placement index ID that is not a statically known, nonempty UTF-8 string. */
export function assertPlacementId(indexId: PlacementIndexId | undefined, refuse: (reason: string) => never): void {
  if (indexId !== undefined) {
    if (typeof indexId === 'object') refuse(`credentialPlacement.indexId is not statically known (${indexId.unresolved})`);
    if (typeof indexId !== 'string' || !indexId.length || indexId.includes('\0') ||
        Buffer.from(indexId, 'utf8').toString('utf8') !== indexId) {
      refuse('credentialPlacement.indexId must be a statically known nonempty UTF-8 string without U+0000');
    }
  }
}

function assertPostgresMarkerColumn(
  column: DatabaseColumn | undefined, required: TableSchema | undefined, diff: TableDiff | undefined,
  refuse: (reason: string) => never,
): void {
  if (column) {
    const storesText = column.dataType === 'text' || (column.dataType === 'character varying' &&
      (column.maxLength === null || (column.maxLength ?? 0) >= INDEX_ID_LENGTH));
    const defaultsToNull = column.defaultValue === null ||
      /^null::(?:text|character varying|varchar)(?:\(\d+\))?$/i.test(column.defaultValue.trim());
    if (!storesText || !defaultsToNull || !column.isNullable || column.domainName || column.isGenerated ||
        column.isPrimaryKey || column.isUnique) {
      refuse('the existing column must be a nullable, writable string of at least 255 characters with a NULL default');
    }
  } else {
    const [key, planned] = Object.entries(required?.fields ?? {})
      .find(([key, field]) => (field.fieldName ?? key) === OAUTH_MARKER_COLUMN) ?? [];
    if (!(diff?.action === 'create' || diff?.missingColumns?.includes(OAUTH_MARKER_COLUMN)) ||
        planned?.type !== 'string' || planned.required || planned.unique || planned.defaultValue != null || planned.references ||
        (diff?.action === 'create' && key === 'id')) {
      refuse('the migration would not add a compatible nullable string column with a NULL default');
    }
  }
}

/** Check the marker and dependencies specific to the token table. */
export function assertPostgresAuthFnMarker(
  name: string,
  catalog: PostgresMarkerCatalog,
  required: TableSchema | undefined,
  diff: TableDiff | undefined,
  indexId?: PlacementIndexId,
): void {
  const target = `${catalog.schema}.${name}`;
  const refuse = (reason: string): never => {
    throw new Error(`Cannot verify AuthFn marker ${target}.${OAUTH_MARKER_COLUMN}: ${reason}. Correct the OAuth token schema and retry.`);
  };
  assertPostgresIdentifier(name, catalog.identifierLimit);
  if (catalog.encoding !== 'UTF8') refuse(`unsupported PostgreSQL database encoding (${catalog.encoding ?? 'unknown'})`);
  const column = catalog.table?.columns.find((candidate) => candidate.columnName === OAUTH_MARKER_COLUMN);
  assertPostgresPlacementId(column, indexId, refuse);
  assertPostgresMarkerColumn(column, required, diff, refuse);
  if (catalog.dependencies.length) {
    const objects = catalog.dependencies.map(({ kind, name }) => `${kind} ${name}`).join(', ');
    refuse(`dependent or unresolved schema objects (${objects})`);
  }

  const replacements = new Set(diff?.changedIndexes?.map((index) => index.name));
  for (const index of required?.indexes ?? []) {
    assertPostgresIdentifier(index.name, catalog.identifierLimit);
    const qualified = `${catalog.schema}.${index.name}`;
    if (index.fields.some((field) => (required?.fields[field]?.fieldName ?? field) === OAUTH_MARKER_COLUMN)) {
      refuse(`planned index ${qualified} would depend on the marker`);
    }
    if (!replacements.has(index.name) && catalog.objects.some((object) =>
      object.name === index.name && object.kind === 'index' && object.owner_table === name && object.complex_index)) {
      refuse(`cannot verify the required definition of index ${qualified}`);
    }
  }
}

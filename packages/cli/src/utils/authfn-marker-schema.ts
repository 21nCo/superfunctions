import { Buffer } from 'node:buffer';
import type { TableSchema } from '@superfunctions/db';
import type { DatabaseTable } from './introspection.js';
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
}

export type PlacementIndexId = string | { unresolved: string };

function assertPostgresIdentifier(identifier: string, limit: number): void {
  if (!identifier || identifier.includes('\0') || Buffer.byteLength(identifier) > limit) {
    throw new Error(`Cannot use PostgreSQL identifier ${JSON.stringify(identifier)} (limit ${limit} bytes). Correct the name and retry.`);
  }
}

/** Validate explicit table, index and column names in a batch scoped to one PostgreSQL schema. */
export function assertPostgresPlanClaims(
  schema: string,
  identifierLimit: number,
  claims: readonly PostgresPlanClaim[],
  objects: readonly PostgresSchemaObject[],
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
  for (const claim of claims) {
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
    if (claim.kind === 'column') continue;

    let foundReplacement = false;
    for (const object of byName.get(name) ?? []) {
      if (object.type_only && claim.kind !== 'table') continue;
      if (!replaces || object.kind !== 'index' || object.owner_table !== table) {
        refuse(`name is occupied by ${object.kind} ${object.name}${object.owner_table ? ` on ${schema}.${object.owner_table}` : ''}`);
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
    }
    if (replaces && !foundReplacement) refuse(`cannot verify the current index ${qualified} for replacement`);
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
  if (indexId !== undefined) {
    if (typeof indexId === 'object') refuse(`credentialPlacement.indexId is not statically known (${indexId.unresolved})`);
    if (typeof indexId !== 'string' || !indexId.length || indexId.includes('\0') ||
        Buffer.from(indexId, 'utf8').toString('utf8') !== indexId) {
      refuse('credentialPlacement.indexId must be a statically known nonempty UTF-8 string without U+0000');
    }
    if (typeof indexId === 'string' && column?.dataType === 'character varying' &&
        column.maxLength != null && [...indexId].length > column.maxLength) {
      refuse(`credentialPlacement.indexId exceeds the marker capacity of ${column.maxLength} characters`);
    }
  }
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

  if (catalog.dependencies.length) {
    refuse(`dependent or unresolved schema objects (${catalog.dependencies.map(({ kind, name }) => `${kind} ${name}`).join(', ')})`);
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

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
  owner_oid?: string | null;
  constraint_name?: string | null;
  constraint_type?: string | null;
  constraint_table?: string | null;
  complex_index?: boolean | null;
  replica_identity?: boolean | null;
}

export interface PostgresMarkerCatalog {
  schema: string;
  oid: string | null;
  encoding: string;
  identifierLimit: number;
  table?: DatabaseTable;
  dependencies: Array<{ kind: string; name: string }>;
  objects: PostgresSchemaObject[];
}

export interface PostgresPlanClaim {
  kind: 'table' | 'index';
  name: string;
  schema: string;
  namespace: string;
}

/** Check the marker and the precise index statements the per-table diff would emit. */
export function assertPostgresAuthFnMarker(
  name: string,
  catalog: PostgresMarkerCatalog,
  required: TableSchema | undefined,
  diff: TableDiff | undefined,
  earlierClaims: readonly PostgresPlanClaim[],
  indexId?: string | null,
): void {
  const target = `${catalog.schema}.${name}`;
  const refuse = (reason: string): never => {
    throw new Error(`Cannot verify AuthFn marker ${target}.${OAUTH_MARKER_COLUMN}: ${reason}. Correct the OAuth token schema and retry.`);
  };
  const assertIdentifier = (identifier: string) => {
    if (!identifier || identifier.includes('\0') || Buffer.byteLength(identifier) > catalog.identifierLimit) {
      refuse(`cannot use PostgreSQL identifier ${JSON.stringify(identifier)} (limit ${catalog.identifierLimit} bytes)`);
    }
  };
  assertIdentifier(name);
  if (catalog.encoding !== 'UTF8') refuse(`unsupported PostgreSQL database encoding (${catalog.encoding ?? 'unknown'})`);
  const column = catalog.table?.columns.find((candidate) => candidate.columnName === OAUTH_MARKER_COLUMN);
  if (indexId !== undefined) {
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
  const creates = new Set(diff?.missingIndexes?.map((index) => index.name));
  const reserved = new Map(earlierClaims.filter((claim) => claim.schema === catalog.schema)
    .map((claim) => [claim.name, `${claim.kind} ${claim.name} in the ${claim.namespace} migration plan`]));
  if (diff?.action === 'create') {
    if (reserved.has(name)) refuse(`table name ${target} is claimed by an earlier migration plan`);
    reserved.set(name, `token table ${target}`);
  }

  for (const index of required?.indexes ?? []) {
    assertIdentifier(index.name);
    const replacing = replacements.has(index.name);
    const creating = diff?.action === 'create' || creates.has(index.name);
    const qualified = `${catalog.schema}.${index.name}`;
    const claimant = reserved.get(index.name);
    if ((creating || replacing) && claimant) {
      refuse(`index name ${qualified} is claimed by ${claimant}`);
    }
    reserved.set(index.name, `an earlier planned index ${qualified}`);
    if (index.fields.some((field) => (required?.fields[field]?.fieldName ?? field) === OAUTH_MARKER_COLUMN)) {
      refuse(`planned index ${qualified} would depend on the marker`);
    }
    const objects = catalog.objects.filter((object) => object.name === index.name);
    for (const object of objects) {
      const ownIndex = object.kind === 'index' && catalog.oid !== null && object.owner_oid === catalog.oid;
      if (creating || (replacing && !ownIndex)) refuse(`index name ${qualified} is occupied by ${object.kind} ${object.name}`);
      if (ownIndex && replacing && object.replica_identity) refuse(`cannot replace replica identity index ${qualified}`);
      if (ownIndex && replacing && object.constraint_name) {
        const kind = object.constraint_type === 'f' ? 'foreign key' : 'constraint';
        refuse(`cannot replace index ${qualified} because ${kind} ${object.constraint_name} on ${object.constraint_table} depends on it`);
      }
      if (ownIndex && object.complex_index) refuse(`cannot verify the required definition of index ${qualified}`);
    }
    if (replacing && !objects.some((object) => object.kind === 'index' && object.owner_oid === catalog.oid)) {
      refuse(`cannot verify the current index ${qualified} for replacement`);
    }
  }
}

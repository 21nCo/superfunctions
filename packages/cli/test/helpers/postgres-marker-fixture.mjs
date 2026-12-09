export const tokenTable = 'tenant_auth_oauth_provider_tokens';
export const tokenIndex = 'test_token_lookup';
export const markerColumn = 'placement_retired_index_id';
export const tokenSchema = {
  modelName: 'oauth_provider_tokens',
  fields: {
    id: { type: 'string', required: true },
    grant_id: { type: 'string' },
    legacy_id: { type: 'string' },
    [markerColumn]: { type: 'string', maxLength: 255 },
  },
  indexes: [{ name: tokenIndex, fields: ['grant_id'] }],
};

const textColumn = (column_name, overrides = {}) => ({
  column_name,
  data_type: 'text',
  character_maximum_length: null,
  is_nullable: 'YES',
  column_default: null,
  is_primary_key: false,
  is_unique: false,
  ...overrides,
});

export const tokenIndexObject = (extra = {}) => ({
  name: tokenIndex,
  kind: 'index',
  owner_table: tokenTable,
  ...extra,
});

export const incomingForeignKey = tokenIndexObject({
  constraint_name: 'test_token_parent_fk',
  constraint_type: 'f',
  constraint_table: 'test_child',
});

export function postgresMarkerFixture({
  relation = {}, marker, dependencies = [], objects = [], indexes = [], siblings = [], columns = [],
} = {}) {
  const target = {
    oid: '42', schema: 'Tenant.OAuth', creation_schema: 'Tenant.OAuth', relkind: 'r', relpersistence: 'p',
    encoding: 'UTF8', identifier_limit: 63, attnum: marker ? 4 : null, ...relation,
  };
  const tables = [...siblings, ...(target.oid ? [{ schema: target.schema, name: tokenTable }] : [])];
  return async (sql, params) => {
    if (sql.includes('AS batch_comment')) return { rows: [] };
    if (sql.includes('AS tracker_columns')) {
      return { rows: [{ schema: params[0] ?? 'test_tracking', table: params[1], persistent_tracker: true, oid: '16386', version_type: 'integer', exact_namespace: true, tracker_columns: ['namespace', 'version', 'updated_at'] }] };
    }
    if (sql.includes('AS target(name, position)')) {
      const names = params[0].length ? params[0] : [null];
      return { rows: names.map((name) => {
        const table = tables.find((entry) => entry.name === name);
        return { name, schema: table?.schema, kind: table ? 'table' : null, creation_schema: target.creation_schema,
          creation_schemas: [target.creation_schema], identifier_limit: target.identifier_limit };
      }) };
    }
    if (sql.includes('pg_catalog.to_regclass')) {
      return { rows: [target] };
    }
    if (sql.includes('information_schema.tables')) {
      return { rows: tables.filter((table) => table.schema === params[0]).map(({ name }) => ({ table_name: name })) };
    }
    if (sql.includes('information_schema.columns')) {
      const id = textColumn('id', { is_primary_key: true, is_nullable: 'NO' });
      if (params[1] !== tokenTable) return { rows: [id] };
      return { rows: [
        id, textColumn('grant_id'), textColumn('legacy_id'),
        ...(marker ? [textColumn(markerColumn, marker)] : []),
        ...columns.map((name) => textColumn(name)),
      ] };
    }
    if (sql.includes('FROM pg_catalog.pg_indexes')) {
      return { rows: tables.find((table) => table.name === params[1])?.indexes ?? (params[1] === tokenTable ? indexes : []) };
    }
    if (sql.includes('pg_catalog.pg_attrdef')) return { rows: dependencies };
    if (sql.includes('LEFT JOIN pg_catalog.pg_am')) {
      const [schema, names] = params;
      return { rows: objects.filter((item) => names.includes(item.name) && (item.schema ?? target.schema) === schema) };
    }
    throw new Error(`Unexpected PostgreSQL query: ${sql}`);
  };
}

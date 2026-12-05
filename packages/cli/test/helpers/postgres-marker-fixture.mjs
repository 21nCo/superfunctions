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

export const incomingForeignKey = {
  name: tokenIndex,
  kind: 'index',
  owner_oid: '42',
  constraint_name: 'test_token_parent_fk',
  constraint_type: 'f',
  constraint_table: 'test_child',
};

export function postgresMarkerFixture({ relation = {}, marker, dependencies = [], objects = [], indexes = [] } = {}) {
  return async (sql, params) => {
    if (sql.includes('pg_catalog.to_regclass')) {
      return { rows: [{
        oid: '42', schema: 'Tenant.OAuth', creation_schema: 'Tenant.OAuth', relkind: 'r', relpersistence: 'p',
        encoding: 'UTF8', identifier_limit: 63, attnum: marker ? 4 : null, ...relation,
      }] };
    }
    if (sql.includes('information_schema.tables')) return { rows: [] };
    if (sql.includes('information_schema.columns')) {
      return { rows: [
        textColumn('id', { is_primary_key: true, is_nullable: 'NO' }), textColumn('grant_id'), textColumn('legacy_id'),
        ...(marker ? [textColumn(markerColumn, marker)] : []),
      ] };
    }
    if (sql.includes('FROM pg_catalog.pg_indexes')) return { rows: indexes };
    if (sql.includes('pg_catalog.pg_attrdef')) return { rows: dependencies };
    if (sql.includes('LEFT JOIN pg_catalog.pg_am')) {
      const [schema, names] = params;
      return { rows: objects.filter((item) => names.includes(item.name) && (item.schema ?? 'Tenant.OAuth') === schema) };
    }
    throw new Error(`Unexpected PostgreSQL query: ${sql}`);
  };
}

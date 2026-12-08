import { AdapterError, AdapterErrorCode, QueryFailedError } from '../adapter/errors.js';
import type { InspectSqliteModelParams, RawSqlExecutor, SqliteModelInspection } from '../adapter/types.js';
import { readSqliteModel, type SqliteModelMapping } from './sqlite-metadata.js';

export function createSqliteModelInspector(
  rawSql: RawSqlExecutor,
  resolve: (params: InspectSqliteModelParams) => SqliteModelMapping,
  platform?: 'sqlite' | 'd1',
): (params: InspectSqliteModelParams) => Promise<SqliteModelInspection> {
  return async (params) => {
    const model = params?.model;
    const fields = Array.isArray(params?.fields) ? Array.from(params.fields) : undefined;
    if (!isIdentifier(model) || !fields || !fields.every(isIdentifier)) {
      throw new AdapterError(AdapterErrorCode.INVALID_QUERY, 'SQLite inspection requires a model and a list of field names');
    }

    let mapping: SqliteModelMapping;
    try {
      mapping = resolve({ model, fields });
      if (!isIdentifier(mapping.table) ||
        (mapping.schema !== undefined && !isIdentifier(mapping.schema)) ||
        !Object.values(mapping.columns).every(isIdentifier)) {
        throw new Error('Invalid mapped SQLite identifier');
      }
    } catch (cause) {
      throw new AdapterError(AdapterErrorCode.SCHEMA_INVALID, 'Could not resolve the SQLite model or its fields', { cause });
    }

    let result: Awaited<ReturnType<typeof readSqliteModel>>;
    try {
      result = await readSqliteModel(rawSql.query.bind(rawSql), mapping, platform);
    } catch (cause) {
      throw new QueryFailedError('Could not read SQLite table metadata', { cause, context: { model, table: mapping.table } });
    }
    switch (result.status) {
      case 'ok':
        return result.inspection;
      case 'missing-table':
        throw new AdapterError(AdapterErrorCode.NOT_FOUND, 'The mapped SQLite table does not exist', {
          context: { model, table: mapping.table, schema: mapping.schema },
        });
      case 'missing-column':
        throw new AdapterError(AdapterErrorCode.SCHEMA_INVALID, 'The mapped SQLite column does not exist', {
          context: { model, table: mapping.table, field: result.field },
        });
    }
  };
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

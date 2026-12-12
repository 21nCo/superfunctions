import { OperationNotSupportedError } from '../adapter/errors.js';

const utf8 = new TextEncoder();

export function exactTextSql<T>(
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => T,
  dialect: 'postgres' | 'sqlite' | 'mysql',
  column: unknown,
  value: string,
): T {
  switch (dialect) {
    case 'postgres': {
      // Limit the comparison to variable-length text. For example, casting
      // a padded char(n) to text discards trailing spaces.
      const hex = Array.from(utf8.encode(value), (byte) => byte.toString(16).padStart(2, '0')).join('');
      // SQL_ASCII can store arbitrary bytes. Compare those bytes directly
      // so an unrelated non-UTF-8 row cannot abort the predicate.
      return sql`(pg_typeof(${column}) IN ('text'::regtype, 'varchar'::regtype)
        AND convert_to(${column}::text, CASE current_setting('server_encoding')
          WHEN 'SQL_ASCII' THEN 'SQL_ASCII'::name ELSE 'UTF8'::name END) = decode(${hex}, 'hex'))`;
    }
    case 'sqlite':
      // Comparing blobs avoids both text collation and numeric coercion.
      return sql`(typeof(${column}) = 'text' AND CAST(${column} AS BLOB) = CAST(${value} AS BLOB))`;
    default:
      throw new OperationNotSupportedError('eq_exact', dialect);
  }
}

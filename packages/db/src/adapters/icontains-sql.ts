import { SchemaValidationError } from '../adapter/errors.js';

/**
 * Escape SQL LIKE wildcards to prevent SQL injection
 * Uses ! as an explicit SQL LIKE escape character and escapes every input
 * character that could otherwise alter the pattern, including backslashes.
 */
export function escapeLikeWildcards(value: string): string {
  return value.replace(/[\\!%_]/g, '!$&');
}

type SqlTag<T> = (strings: TemplateStringsArray, ...values: unknown[]) => T;

/** `column LIKE pattern` for a pattern whose literal text went through `escapeLikeWildcards`. */
export function escapedLikeSql<T>(
  sql: SqlTag<T>,
  column: unknown,
  pattern: string,
): T {
  return sql`${column} LIKE ${pattern} ESCAPE '!'`;
}

const icontainsPattern = (value: string) => `%${escapeLikeWildcards(value)}%`;

/** Cloudflare D1 refuses a LIKE pattern over 50 bytes, far below SQLite's own limit. */
const D1_MAX_PATTERN_BYTES = 50;

/** Report a LIKE pattern that D1 would refuse, before the query runs. */
export function assertD1LikePattern(operator: string, field: string, pattern: string): void {
  if (new TextEncoder().encode(pattern).length > D1_MAX_PATTERN_BYTES) {
    const problem = `${operator} on ${field} is too long for D1, which limits a LIKE pattern to ${D1_MAX_PATTERN_BYTES} bytes`;
    throw new SchemaValidationError(problem, [problem]);
  }
}

/** Report an `icontains` value whose pattern D1 would refuse, before the query runs. */
export function assertD1IcontainsValue(field: string, value: string | symbol): void {
  if (typeof value === 'string') assertD1LikePattern('icontains', field, icontainsPattern(value));
}

/** Whether a column holds text, by its type or, on SQLite, by the stored value. False or NULL for a NULL value. */
export function holdsTextSql<T>(sql: SqlTag<T>, dialect: 'postgres' | 'sqlite' | 'mysql', column: unknown): T {
  switch (dialect) {
    case 'postgres':
      // String and enum type categories, which include citext and domains over text.
      // The list does not reference the column, so PostgreSQL reads it once per query.
      return sql`${column} IS NOT NULL AND pg_typeof(${column})::oid = ANY (ARRAY(
        SELECT oid FROM pg_catalog.pg_type WHERE typcategory IN ('S', 'E')
      ))`;
    case 'sqlite':
      return sql`typeof(${column}) = 'text'`;
    case 'mysql':
      // Numeric, temporal, JSON and binary columns all report the binary character set.
      return sql`charset(${column}) <> 'binary'`;
  }
}

/**
 * `lower(column) LIKE lower(?)` on every dialect, plus a guard for columns that
 * hold no text: SQLite and MySQL would otherwise compare a number's digits, and
 * PostgreSQL has no `lower` for one. PostgreSQL and MySQL also name collations,
 * so the column's or database's locale cannot change how ASCII letters match.
 */
export function icontainsSql<T>(
  sql: SqlTag<T>,
  dialect: 'postgres' | 'sqlite' | 'mysql',
  column: unknown,
  value: string | symbol,
): T {
  // MATCHES_NOTHING: the schema declares a field that is not a string.
  if (typeof value !== 'string') return sql`1 = 0`;
  const pattern = icontainsPattern(value);
  const holdsText = holdsTextSql(sql, dialect, column);
  switch (dialect) {
    case 'postgres':
      // The "C" pass folds ASCII first: a Turkish locale would lower I to a dotless i.
      // format() keeps the padding of a CHAR(n) value, which a cast to text drops, but turns NULL into ''.
      return sql`(${holdsText} AND lower(lower(format('%s', ${column}) COLLATE "C") COLLATE "default")
        LIKE lower(lower(${pattern}::text COLLATE "C") COLLATE "default") ESCAPE '!')`;
    case 'sqlite':
      return sql`(${holdsText} AND lower(${column}) LIKE lower(${pattern}) ESCAPE '!')`;
    case 'mysql':
      // The default collations ignore accents in LIKE; utf8mb4_bin compares exact characters.
      return sql`(${holdsText}
        AND lower(CONVERT(${column} USING utf8mb4) COLLATE utf8mb4_bin)
        LIKE lower(CONVERT(${pattern} USING utf8mb4) COLLATE utf8mb4_bin) ESCAPE '!')`;
  }
}

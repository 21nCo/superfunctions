/**
 * Escape SQL LIKE wildcards to prevent SQL injection
 * Uses ! as an explicit SQL LIKE escape character and escapes every input
 * character that could otherwise alter the pattern, including backslashes.
 */
export function escapeLikeWildcards(value: string): string {
  return value.replace(/[\\!%_]/g, '!$&');
}

/**
 * `lower(column) LIKE lower(?)` on every dialect, plus a guard for columns that
 * hold no text: SQLite and MySQL would otherwise compare a number's digits, and
 * PostgreSQL has no `lower` for one.
 */
export function icontainsSql<T>(
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => T,
  dialect: 'postgres' | 'sqlite' | 'mysql',
  column: unknown,
  value: string,
): T {
  const pattern = `%${escapeLikeWildcards(value)}%`;
  switch (dialect) {
    case 'postgres':
      // String and enum type categories, which include citext and domains over text.
      // The list does not reference the column, so PostgreSQL reads it once per query.
      return sql`(pg_typeof(${column})::oid = ANY (ARRAY(
        SELECT oid FROM pg_catalog.pg_type WHERE typcategory IN ('S', 'E')
      )) AND lower(${column}::text) LIKE lower(${pattern}::text) ESCAPE '!')`;
    case 'sqlite':
      return sql`(typeof(${column}) = 'text' AND lower(${column}) LIKE lower(${pattern}) ESCAPE '!')`;
    case 'mysql':
      // Numeric, temporal, JSON and binary columns all report the binary character set.
      return sql`(charset(${column}) <> 'binary' AND lower(${column}) LIKE lower(${pattern}) ESCAPE '!')`;
  }
}

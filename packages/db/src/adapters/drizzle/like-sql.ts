import type { LikeOperator } from '../../adapter/icontains.js';
import { assertD1LikePattern, holdsTextSql } from '../icontains-sql.js';

/** The same pattern for GLOB, SQLite's case-sensitive match. A bracket makes GLOB's own wildcards literal. */
const globPattern = (pattern: string): string => pattern
  .replace(/[*?[]/g, '[$&]')
  .replaceAll('%', '*')
  .replaceAll('_', '?');

/**
 * Match a column's whole text against a pattern whose only special characters are
 * `%` and `_`. A column that holds no text matches no operator, negated or not.
 */
export function likeSql<T>(
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => T,
  platform: 'postgres' | 'sqlite' | 'd1' | 'mysql',
  { column, field, operator, pattern }: { column: unknown; field: string; operator: LikeOperator; pattern: string | symbol },
): T {
  // MATCHES_NOTHING: the field is declared as something other than a string.
  if (typeof pattern !== 'string') return sql`1 = 0`;
  const dialect = platform === 'd1' ? 'sqlite' : platform;
  const ignoreCase = operator.endsWith('ilike');

  const match = (): T => {
    switch (dialect) {
      case 'postgres':
        // format() keeps the padding of a CHAR(n) value, which a cast to text drops.
        // Folding ASCII in the "C" collation first keeps a Turkish locale from lowering I to a dotless i.
        return ignoreCase
          ? sql`lower(format('%s', ${column}) COLLATE "C") COLLATE "default"
            ILIKE lower(${pattern}::text COLLATE "C") COLLATE "default" ESCAPE ''`
          : sql`format('%s', ${column}) COLLATE "C" LIKE ${pattern}::text ESCAPE ''`;
      case 'sqlite': {
        const compiled = ignoreCase ? pattern : globPattern(pattern);
        if (platform === 'd1') assertD1LikePattern(operator, field, compiled);
        // SQLite's LIKE has no escape character unless the query names one.
        return ignoreCase ? sql`lower(${column}) LIKE lower(${compiled})` : sql`${column} GLOB ${compiled}`;
      }
      case 'mysql': {
        // MySQL's LIKE escapes with a backslash by default, and some SQL modes refuse an empty ESCAPE.
        const escaped = pattern.replaceAll('!', '!!');
        // utf8mb4_bin compares exact characters. LIKE BINARY would let _ match one byte of a longer character.
        const text = sql`CONVERT(${column} USING utf8mb4) COLLATE utf8mb4_bin`;
        const value = sql`CONVERT(${escaped} USING utf8mb4) COLLATE utf8mb4_bin`;
        return ignoreCase ? sql`lower(${text}) LIKE lower(${value}) ESCAPE '!'` : sql`${text} LIKE ${value} ESCAPE '!'`;
      }
    }
  };

  const holdsText = holdsTextSql(sql, dialect, column);
  return operator.startsWith('not_') ? sql`(${holdsText} AND NOT (${match()}))` : sql`(${holdsText} AND ${match()})`;
}

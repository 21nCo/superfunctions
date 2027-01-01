import type { SQL, sql as drizzleSql } from 'drizzle-orm';
import { SchemaValidationError } from '../../adapter/errors.js';
import type { LikeOperator } from '../../adapter/icontains.js';
import { assertD1LikePattern, holdsTextSql } from '../icontains-sql.js';

type Sql = typeof drizzleSql;

/** The same pattern for GLOB, SQLite's case-sensitive match. A bracket makes GLOB's own wildcards literal. */
const globPattern = (pattern: string): string => pattern
  .replace(/[*?[]/g, '[$&]')
  .replaceAll('%', '*')
  .replaceAll('_', '?');

/**
 * Two characters without case that the pattern does not use, as code points. In the
 * searched text only `%` and `_` can match them, so they can stand for other characters
 * there. Control characters first, because they take one byte.
 */
function standIns(field: string, pattern: string): [number, number] {
  const free: number[] = [];
  for (let code = 1; code <= 0xf8ff; code = code === 0x1f ? 0xe000 : code + 1) {
    if (!pattern.includes(String.fromCharCode(code)) && free.push(code) === 2) return [free[0], free[1]];
  }
  const problem = `The pattern on ${field} uses too many different characters`;
  throw new SchemaValidationError(problem, [problem]);
}

/**
 * `_` is one UTF-16 code unit, as in JavaScript, but SQL counts whole characters. A
 * filler before each character that takes two units makes both counts the same.
 */
const fillPattern = (pattern: string, filler: number): string =>
  pattern.replace(/[\u{10000}-\u{10ffff}]/gu, `${String.fromCharCode(filler)}$&`);

const fillPostgresText = (sql: Sql, text: SQL, filler: number): SQL => sql`regexp_replace(${text},
  E'([\\\\U00010000-\\\\U0010FFFF])', chr(${sql.raw(String(filler))}) || E'\\\\1', 'g')`;

function fillSqliteText(sql: Sql, platform: 'sqlite' | 'd1', text: SQL, filler: number): SQL {
  const fill = sql.raw(`char(${filler})`);
  // In UTF-8, the characters that take two UTF-16 units are those that start with one of these bytes.
  const byLeadByte = ['F0', 'F1', 'F2', 'F3', 'F4'].reduce((filled, byte) => {
    const lead = sql.raw(`CAST(x'${byte}' AS TEXT)`);
    return sql`replace(${filled}, ${lead}, ${fill} || ${lead})`;
  }, text);
  // D1 always stores UTF-8. A UTF-16 SQLite database has no such bytes, so there each character is read.
  if (platform === 'd1') return byLeadByte;
  return sql`CASE WHEN length(CAST('a' AS BLOB)) = 1 THEN ${byLeadByte} ELSE (
    WITH RECURSIVE stored(t) AS (SELECT ${text}), each_char(i, c) AS (
      SELECT 1, substr(t, 1, 1) FROM stored
      UNION ALL SELECT i + 1, substr(t, i + 1, 1) FROM each_char, stored WHERE i < length(t)
    ) SELECT group_concat(CASE WHEN unicode(c) > 65535 THEN ${fill} || c ELSE c END, '') FROM each_char
  ) END`;
}

/**
 * The column's text with another character in place of NUL, where LIKE and GLOB stop
 * reading. replace() cannot search for NUL, but in JSON it is the text \u0000. Backslashes
 * step aside meanwhile, so that no other text looks like that escape. The other character
 * is also written as an escape: older SQLite versions refuse a raw one in JSON.
 */
function sqliteTextWithoutNul(sql: Sql, column: unknown, [nul, backslash]: [number, number]): SQL {
  const [forNul, forBackslash] = [nul, backslash].map((code) => sql.raw(`char(${code})`));
  const escapedForNul = sql.raw(`'\\u${nul.toString(16).padStart(4, '0')}'`);
  return sql`CASE WHEN instr(${column}, char(0)) > 0 THEN replace(json_extract(replace(json_quote(
    replace(replace(${column}, ${forBackslash}, ${forNul}), '\\', ${forBackslash})
  ), '\\u0000', ${escapedForNul}), '$'), ${forBackslash}, '\\') ELSE ${column} END`;
}

/**
 * Whether PostgreSQL drivers return the column's value as a string: every type except
 * those they decode to a number, boolean, array, object or bytes. A domain has the
 * category and output function of its base type.
 */
const postgresReturnsString = (sql: Sql, column: unknown): SQL => sql`${column} IS NOT NULL
  AND pg_typeof(${column})::oid = ANY (ARRAY(
    SELECT oid FROM pg_catalog.pg_type WHERE typoutput IN ('numeric_out'::regproc, 'cash_out'::regproc)
      OR (typcategory NOT IN ('A', 'B', 'C', 'G', 'N')
        AND typoutput NOT IN ('byteaout'::regproc, 'json_out'::regproc, 'jsonb_out'::regproc))
  ))`;

/**
 * Match a column's whole text against a pattern whose only special characters are
 * `%` and `_`. A value that is not read as a string matches no operator, negated or not.
 */
export function likeSql(
  sql: Sql,
  platform: 'postgres' | 'sqlite' | 'd1' | 'mysql',
  { column, field, operator, pattern }: { column: unknown; field: string; operator: LikeOperator; pattern: string | symbol },
): SQL {
  // MATCHES_NOTHING: the field is declared as something other than a string.
  if (typeof pattern !== 'string') return sql`1 = 0`;
  const dialect = platform === 'd1' ? 'sqlite' : platform;
  const ignoreCase = operator.endsWith('ilike');
  // Without `_`, no part of a match depends on how characters are counted.
  const counts = pattern.includes('_');

  const match = (): SQL => {
    switch (dialect) {
      case 'postgres': {
        // format() keeps the padding of a CHAR(n) value, which a cast to text drops.
        const stored = sql`format('%s', ${column}) COLLATE "C"`;
        const [filler] = standIns(field, pattern);
        const text = counts ? fillPostgresText(sql, stored, filler) : stored;
        const value = counts ? fillPattern(pattern, filler) : pattern;
        // Folding ASCII in the "C" collation first keeps a Turkish locale from lowering I to a dotless i.
        return ignoreCase
          ? sql`lower(${text}) COLLATE "default" ILIKE lower(${value}::text COLLATE "C") COLLATE "default" ESCAPE ''`
          : sql`${text} LIKE ${value}::text ESCAPE ''`;
      }
      case 'sqlite': {
        const unused = standIns(field, pattern);
        const stored = sqliteTextWithoutNul(sql, column, unused);
        const text = counts ? fillSqliteText(sql, platform === 'd1' ? 'd1' : 'sqlite', stored, unused[0]) : stored;
        const value = counts ? fillPattern(pattern, unused[0]) : pattern;
        const compiled = ignoreCase ? value : globPattern(value);
        if (platform === 'd1') assertD1LikePattern(operator, field, compiled);
        // SQLite's LIKE has no escape character unless the query names one.
        return ignoreCase ? sql`lower(${text}) LIKE lower(${compiled})` : sql`(${text}) GLOB ${compiled}`;
      }
      case 'mysql': {
        // MySQL's LIKE escapes with a backslash by default, and some SQL modes refuse an empty ESCAPE.
        const escaped = pattern.replaceAll('!', '!!');
        // The default collations ignore accents and case, and BINARY makes `_` one byte. utf8mb4_bin compares exact characters.
        const [text, value] = [column, escaped].map((side) => sql`CONVERT(${side} USING utf8mb4) COLLATE utf8mb4_bin`);
        return ignoreCase
          ? sql`lower(${text}) LIKE lower(${value}) ESCAPE '!'`
          : sql`${text} LIKE ${value} ESCAPE '!'`;
      }
    }
  };

  const readable = dialect === 'postgres' ? postgresReturnsString(sql, column) : holdsTextSql(sql, dialect, column);
  return operator.startsWith('not_') ? sql`(${readable} AND NOT (${match()}))` : sql`(${readable} AND ${match()})`;
}

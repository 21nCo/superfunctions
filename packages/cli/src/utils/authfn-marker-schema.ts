import type { DatabaseColumn } from './introspection.js';

export const OAUTH_TOKEN_MODEL = 'oauth_provider_tokens';
export const OAUTH_MARKER_COLUMN = 'placement_retired_index_id';
const INDEX_ID_LENGTH = 255;

export interface MarkerDependency {
  kind: string;
  name: string;
  /** Null means the catalog cannot establish which columns the object uses. */
  columns: string[] | null;
  generates?: string;
}

export interface MarkerMetadata {
  column?: DatabaseColumn;
  dependencies: MarkerDependency[];
  databaseEncoding?: string | null;
  /** Table default for ADD COLUMN, database default for CREATE TABLE. */
  inheritedCharset?: string | null;
}

export function foldSqlIdentifier(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function markerSchemaProblem(
  dialect: 'sqlite' | 'postgres' | 'mysql',
  metadata: MarkerMetadata,
  planned?: { type: string; maxLength?: number | null; required?: boolean; unique?: boolean; defaultValue?: unknown },
): string | undefined {
  const { column, dependencies, inheritedCharset } = metadata;
  if (column) {
    const type = column.dataType.trim().toLowerCase();
    const storesText = dialect === 'sqlite'
      ? /char|clob|text/.test(type) && !type.includes('int')
      : /^(text|mediumtext|longtext)$/.test(type) ||
        (/^(varchar|character varying)$/.test(type) &&
          (dialect === 'postgres' && column.maxLength === null || (column.maxLength ?? 0) >= INDEX_ID_LENGTH));
    const defaultsToNull = column.defaultValue === null || (dialect !== 'mysql' &&
      typeof column.defaultValue === 'string' &&
      /^(?:\(\s*)*null(?:\s*::\s*(?:text|character varying|varchar)(?:\(\d+\))?)?(?:\s*\))*$/i.test(column.defaultValue.trim()));
    if (!storesText || !column.isNullable || !defaultsToNull || column.isGenerated || column.isVisible === false ||
        column.generationExpression || column.domainName || column.isPrimaryKey || column.isUnique) {
      return 'must be a nullable, writable string of at least 255 characters with a NULL default';
    }
  } else if (!planned || planned.type !== 'string' || planned.required || planned.unique ||
      planned.defaultValue != null ||
      (dialect === 'mysql' && planned.maxLength != null && planned.maxLength < INDEX_ID_LENGTH)) {
    return 'is missing and the migration would not add a compatible marker';
  }

  if (dialect === 'mysql') {
    const charset = column ? column.characterSet : inheritedCharset;
    if (!charset || !/^(utf8mb4|utf16|utf16le|utf32)$/i.test(charset)) {
      return `has an incompatible or unknown effective MySQL character set (${charset ?? 'unknown'})`;
    }
  }
  if (dialect === 'postgres' && metadata.databaseEncoding !== 'UTF8') {
    return `has an incompatible or unknown PostgreSQL database encoding (${metadata.databaseEncoding ?? 'unknown'})`;
  }

  const normalize = dialect === 'postgres' ? (name: string) => name : foldSqlIdentifier;
  const dependentColumns = new Set([OAUTH_MARKER_COLUMN]);
  const usesMarker = (dependency: MarkerDependency) =>
    dependency.columns?.some((name) => dependentColumns.has(normalize(name)));
  let previousSize: number;
  do {
    previousSize = dependentColumns.size;
    for (const dependency of dependencies) {
      if (dependency.generates && usesMarker(dependency)) dependentColumns.add(normalize(dependency.generates));
    }
  } while (dependentColumns.size !== previousSize);

  const dependentObjects = dependencies.filter((dependency) => usesMarker(dependency) || dependency.columns === null);
  return dependentObjects.length
    ? `has dependent or unresolved schema objects (${dependentObjects.map(({ kind, name }) => `${kind} ${name}`).join(', ')})`
    : undefined;
}

export type SqlToken = { kind: 'word' | 'identifier' | 'literal' | 'symbol'; value: string };

/** Catalog expressions already passed the server's parser. Keep literals distinct from identifiers. */
export function sqlTokens(sql: unknown, dialect: 'sqlite' | 'mysql', mode = ''): SqlToken[] | null {
  if (typeof sql !== 'string' || !sql.trim()) return null;
  const mysql = dialect === 'mysql';
  const modes = mode.split(',');
  const escapes = mysql && !modes.includes('NO_BACKSLASH_ESCAPES');
  const quoted = (quote: string, backslash = false) =>
    quote + '(?:' + quote + quote + '|' + (backslash ? '\\\\[\\s\\S]|' : '') +
    '[^' + quote + (backslash ? '\\\\' : '') + '])*' + quote;
  const ansiQuotes = !mysql || modes.includes('ANSI_QUOTES');
  const pattern = new RegExp([
    '\\s+', mysql ? '--(?=\\s|$)[^\\n]*|#[^\\n]*' : '--[^\\n]*', '/\\*[\\s\\S]*?\\*/',
    quoted("'", escapes), quoted('"', !ansiQuotes && escapes), quoted('\x60'),
    ...(!mysql ? ['\\[[^\\]]*\\]'] : []),
    '[\\p{L}\\p{N}_$\\u0080-\\uFFFF]+', '[^\\s\'"\x60]',
  ].join('|'), 'uy');
  const tokens: SqlToken[] = [];
  while (pattern.lastIndex < sql.length) {
    const position = pattern.lastIndex;
    const token = pattern.exec(sql)?.[0];
    if (!token || (mysql && (token === '\\' || /^\/\*(?:!|M!)/i.test(token))) ||
        (token === '/' && sql[position + 1] === '*')) return null;
    if (/^\s|^--|^\/\*/.test(token) || (mysql && token.startsWith('#'))) continue;
    const first = token[0];
    if (first === "'" || (first === '"' && !ansiQuotes)) {
      tokens.push({ kind: 'literal', value: token.slice(1, -1).replaceAll(first + first, first) });
    } else if (first === '"' || first === '\x60' || (!mysql && first === '[')) {
      tokens.push({ kind: 'identifier', value: foldSqlIdentifier(token.slice(1, -1).replaceAll(first + first, first)) });
    } else {
      tokens.push({ kind: /^[\p{L}\p{N}_$\u0080-\uFFFF]/u.test(token) ? 'word' : 'symbol', value: foldSqlIdentifier(token) });
    }
  }
  return tokens;
}

export function tokenIs(token: SqlToken | undefined, value: string): boolean {
  return token?.value === value && (token.kind === 'word' || token.kind === 'symbol');
}

export function columnReferences(tokens: SqlToken[]): string[] {
  return tokens.flatMap((token, index) => {
    if (token.kind === 'word' || token.kind === 'identifier') {
      // Keep identifiers in column positions, excluding functions, qualifiers, types and collations.
      if (['.', '('].some((value) => tokenIs(tokens[index + 1], value)) ||
          ['as', 'collate'].some((value) => tokenIs(tokens[index - 1], value))) return [];
      return [token.value];
    }
    // SQLite also accepts legacy single-quoted names after a qualifier.
    return token.kind === 'literal' && tokenIs(tokens[index - 1], '.')
      ? [foldSqlIdentifier(token.value)] : [];
  });
}

export function expressionColumns(sql: unknown, dialect: 'sqlite' | 'mysql', mode?: string): string[] | null {
  const tokens = sqlTokens(sql, dialect, mode);
  return tokens?.length ? columnReferences(tokens) : null;
}

export function mysqlCatalogExpressionColumns(sql: unknown, mode: string): string[] | null {
  const columns = expressionColumns(sql, 'mysql', mode);
  if (columns !== null || typeof sql !== 'string' || !sql.includes("\\'")) return columns;
  // MySQL escapes catalog quote and backslash characters again when serializing
  // expressions. Their inner SQL uses backslash escapes regardless of session mode.
  return expressionColumns(sql.replaceAll(/\\(['\\])/g, '$1'), 'mysql');
}

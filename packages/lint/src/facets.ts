import type { SourceModule } from '@superfunctions/project/source';
import type { CallExpression, Node } from 'typescript';
import { lex, type Entry, type Lexed } from './lexer.js';

export type Facet = (file: LintFile) => Entry[];

export const BUILT_IN_FACETS = ['imports', 'calls', 'strings', 'sqlTables', 'sqlText', 'routes'] as const;
export type FacetName = typeof BUILT_IN_FACETS[number];

export interface LintFile {
  /** Path from the project directory, with forward slashes. */
  path: string;
  source: string;
  /** The source with comments blanked, at the same offsets. */
  text: string;
  /** What a built-in facet, or one a pack registers, finds in this file. */
  facet(name: FacetName | (string & {})): Entry[];
}

const MARKUP_FILE = /\.(?:svelte|vue|astro)$/;
const TABLE_BUILDER = /(?:^|\.)(?:pgTable|sqliteTable|mysqlTable)$/;
const SQL_IDENTIFIER = String.raw`"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[[^\]]+\]|(?:\$\{\}|[\w$])+`;
const CREATE_TABLE = new RegExp(String.raw`\bcreate\s+(?:\w+\s+){0,2}table\s+(?:if\s+not\s+exists\s+)?(?:` +
  String.raw`(?:${SQL_IDENTIFIER})\s*\.\s*)*(${SQL_IDENTIFIER})`, 'gi');
const SQL_STATEMENT = /^\s*(?:select|insert|update|delete|create|alter|drop|truncate|merge|with)\s/i;
const TOKEN = /\.{3}|\?\.|=>|#?[\w$\u0080-\uffff]+|\S/g;
const NAME = /^#?[\w$\u0080-\uffff]/;
const NOT_CALLED = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return', 'typeof', 'await',
  'void', 'delete', 'throw', 'yield', 'case', 'in', 'of', 'new', 'import', 'super']);
const BEFORE_METHOD = new Set('{ } ; , async get static public private protected abstract override'.split(' '));
// SvelteKit, then the Next app and pages routers with Astro.
const ROUTE_FILE = new RegExp([
  String.raw`(?:^|/)src/routes/(?:.*/)?\+(?:server|(?:page|layout)(?:@[^.]*)?(?:\.server)?)\.(?:[jt]s|svelte)$`,
  String.raw`(?:^|/)app/(?:.*/)?(?:route|page)\.[jt]sx?$`,
  String.raw`(?:^|/)pages/(?:[^_/][^/]*/)*[^_/][^/]*\.(?:[jt]sx?|astro)$`,
].join('|'));

interface Call extends Entry {
  /** Offset of the first argument. */
  argument: number;
}

interface References {
  imports: Entry[];
  calls: Call[];
}

/** `index` moved by `offset` when `value` is there. An escape or a substitution before it leaves the start of the string. */
export function locate(source: string, index: number, offset: number, value: string): number {
  return source.startsWith(value, index + offset) ? index + offset : index;
}

/** Reads imports and calls from tokens. JSX text that looks like a call counts as one. */
function readTokens({ code, strings }: Lexed): References {
  const tokens = [...code.matchAll(TOKEN)].map(({ 0: text, index }) => ({ text, index }));
  const at = (index: number) => tokens[index]?.text ?? '';
  const literals = new Map(strings.map(entry => [entry.index - 1, entry]));
  const imports: Entry[] = [];
  const calls: Call[] = [];

  /** The token before the type arguments that end at `close`, or `close` when there are none. */
  function beforeGenerics(close: number): number {
    for (let index = close, depth = 0; index >= Math.max(0, close - 500); index--) {
      if (at(index) === '>' && at(index - 1) !== '=') depth++;
      else if (at(index) === '<' && --depth === 0) return index - 1;
    }
    return close;
  }

  /** The token after each closing parenthesis, by its opening one. */
  const after = new Map<number, string>();
  const opened: number[] = [];
  tokens.forEach(({ text }, index) => {
    if (text === '(') opened.push(index);
    else if (text === ')') after.set(opened.pop() ?? -1, at(index + 1));
  });

  tokens.forEach((token, open) => {
    const literal = literals.get(token.index);
    const called = at(open - 1) === '(';
    const keyword = at(open - (called ? 2 : 1));
    if (literal && (keyword === 'import' || keyword === (called ? 'require' : 'from')) &&
      !['.', '?.'].includes(at(open - (called ? 3 : 2)))) imports.push(literal);
    if (token.text !== '(') return;

    let index = open - 1;
    if (at(index) === '>' && at(index - 1) !== '=') index = beforeGenerics(index);
    if (at(index) === '?.') index--;
    const path: string[] = [];
    let last = index;
    for (;; index--) {
      while (at(index) === '!') index--;
      if (!NAME.test(at(index))) {
        if (path.length > 0) path.unshift('*');
        break;
      }
      if (path.length === 0) last = index;
      path.unshift(at(index));
      if (at(index - 1) !== '.' && at(index - 1) !== '?.') break;
      index--;
    }
    if (path.length === 0 || (path.length === 1 && NOT_CALLED.has(path[0])) ||
      at(index - 1) === 'function' || at(index - 1) === 'new') return;
    // A method declaration has a body or a return type, and an async arrow function an arrow or a return type.
    if (path.length === 1 && (after.get(open) === '{' ? at(index - 1) !== 'extends' : after.get(open) === ':' ?
      BEFORE_METHOD.has(at(index - 1)) || (path[0] === 'async' && at(index - 1) !== '?') : path[0] === 'async' && after.get(open) === '=>')) return;
    calls.push({ value: path.join('.'), index: tokens[last].index, argument: tokens[open + 1]?.index ?? -1 });
  });
  return { imports, calls };
}

/** Reads imports and calls from the syntax tree of each script. */
function parse(path: string, source: string, { scripts }: Lexed, typescript: SourceModule): References {
  const { findCalls, findImports, parseSourceFile, unwrapExpression } = typescript;
  // As TypeScript, so that JSDoc types in a JavaScript file are not imports.
  const name = MARKUP_FILE.test(path) || path.endsWith('.ts') ? 'script.ts' : 'script.tsx';
  const imports: Entry[] = [];
  const calls: Call[] = [];

  function member(expression: Node): string[] {
    const node = unwrapExpression(expression) as Node & { name?: Node; expression?: Node; text?: string };
    if (node.name && node.expression) return [...member(node.expression), node.name.getText()];
    return [NAME.test(node.getText()) && !node.getChildCount() ? node.getText() : '*'];
  }

  for (const [start, end] of scripts) {
    const file = parseSourceFile(name, source.slice(start, end));
    for (const { specifier, node } of findImports(file)) imports.push({ value: specifier, index: start + node.getStart() });
    for (const { expression, arguments: args } of findCalls(file) as CallExpression[]) {
      const callee = unwrapExpression(expression) as Node & { name?: Node };
      const value = member(callee).join('.');
      if (value === '*' || NOT_CALLED.has(value)) continue;
      calls.push({ value, index: start + (callee.name ?? callee).getStart(), argument: args[0] ? start + args[0].getStart() : -1 });
    }
  }
  return { imports, calls };
}

function createdTables(sql: string): Entry[] {
  return [...lex(sql, 'sql').code.matchAll(CREATE_TABLE)].flatMap(match => {
    const name = match[1];
    const quoted = '"`['.includes(name[0]);
    const value = quoted ? name.slice(1, -1).replaceAll(name[0].repeat(2), name[0]) : name;
    return value.includes('${}') ? [] : [{ value, index: match.index + match[0].length - name.length + Number(quoted) }];
  });
}

/** Reads one file. Without `typescript`, imports and calls come from the lexer alone. */
export function readFile(path: string, source: string, extra: Record<string, Facet> = {}, typescript?: SourceModule): LintFile {
  const isSql = path.endsWith('.sql');
  const lexed = lex(source, isSql ? 'sql' : MARKUP_FILE.test(path) ? 'markup' : 'script');
  const { text, strings } = lexed;
  let references: References | undefined;

  function readReferences(): References {
    try {
      if (typescript && !isSql) return parse(path, source, lexed, typescript);
    } catch (error) {
      // Code nested too deeply for the recursive parser still has its tokens.
      if (!(error instanceof RangeError)) throw error;
    }
    return isSql ? { imports: [], calls: [] } : readTokens(lexed);
  }

  const facets: Record<string, Facet> = {
    ...extra,
    imports: () => (references ??= readReferences()).imports,
    calls: () => (references ??= readReferences()).calls,
    strings: () => strings,
    sqlText: () => isSql ? [{ value: text, index: 0 }] : strings
      .map(({ value, index }) => ({ value: lex(value, 'sql').text, index })).filter(({ value }) => SQL_STATEMENT.test(value)),
    sqlTables: () => {
      if (isSql) return createdTables(source);
      const built = (references ??= readReferences()).calls.filter(({ value }) => TABLE_BUILDER.test(value))
        .flatMap(({ argument }) => strings.find(({ index }) => index - 1 === argument) ?? []);
      return [...built, ...strings.flatMap(({ value, index }) => createdTables(value)
        .map(table => ({ value: table.value, index: locate(source, index, table.index, table.value) })))];
    },
    routes: () => ROUTE_FILE.test(path) ? [{ value: path, index: 0 }] : [],
  };
  const read = new Map<string, Entry[]>();
  const file: LintFile = {
    path, source, text,
    facet(name) {
      if (!Object.hasOwn(facets, name)) throw new Error(`No pack registers the facet ${name}`);
      const entries = read.get(name) ?? facets[name](file);
      read.set(name, entries);
      return entries;
    },
  };
  return file;
}

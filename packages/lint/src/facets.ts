import type { SourceModule } from '@superfunctions/project/source';
import type { CallExpression, Node } from 'typescript';
import { lex, type Entry, type Lexed, type Range } from './lexer.js';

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
const CREATE_TABLE = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?(?:(?!(?:a|an|the)\s)\w+\s+){0,2}table\s+(?:if\s+not\s+exists\s+)?(?!if\s+not\s+exists\b)(?:` +
  String.raw`(?:${SQL_IDENTIFIER})\s*\.\s*)*(${SQL_IDENTIFIER})`, 'gi');
const SQL_STATEMENT = /^\s*(?:select(?=\s|\()|(?:insert|update|delete|create|alter|drop|truncate|merge|with)(?=\s))/i;
const TOKEN = /\.{3}|\?\.|=>|\?\?|&&|\|\||#?[\w$\u0080-\uffff]+|\S/g;
const NAME = /^#?[\w$\u0080-\uffff]/;
const LOGICAL = /^(?:\?\?|&&|\|\|)$/;
const NOT_CALLED = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return', 'typeof', 'await',
  'void', 'delete', 'throw', 'yield', 'case', 'in', 'new', 'import', 'super']);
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

export function locate(entry: Entry, offset: number): number {
  return entry.offsets?.[offset] ?? entry.index + offset;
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
      if (LOGICAL.test(at(index))) return close;
      if (at(index) === '>' && at(index - 1) !== '=') depth++;
      else if (at(index) === '<' && --depth === 0) return index - 1;
    }
    return close;
  }

  // Skip nested type syntax but stop at operators that join runtime expressions.
  function typeEnd(index: number, end: number, stopAtArrow = false): number {
    let depth = 0;
    for (; index < end; index++) {
      const token = at(index);
      if (LOGICAL.test(token)) return index;
      if (depth === 0 && (/^(?:[?:,;=+*/%]|in|instanceof)$/.test(token) || (stopAtArrow && token === '=>'))) return index;
      if ('(<[{'.includes(token)) depth++;
      if (')>]}'.includes(token) && --depth < 0) return index;
    }
    return depth === 0 ? end : -1;
  }

  const parens = new Map<number, number>();
  const forHeads = new Set<number>();
  const ofOperators = new Set<number>();
  const opened: number[] = [];
  tokens.forEach(({ text }, index) => {
    if (text === '(') {
      opened.push(index);
      if (at(index - 1) === 'for' || (at(index - 1) === 'await' && at(index - 2) === 'for')) forHeads.add(index);
    } else if (text === ')' && opened.length > 0) {
      const open = opened.pop()!;
      parens.set(open, index);
      parens.set(index, open);
    } else if (text === 'of') {
      const open = opened.at(-1) ?? 0;
      const prior = at(index - 1);
      if ((NAME.test(prior) || prior === ']' || prior === '}' || (prior === ')' && parens.has(index - 1))) &&
        !['const', 'let', 'var', 'await', 'in', 'instanceof', 'typeof', 'void', 'delete', 'yield', 'new'].includes(prior) &&
        forHeads.delete(open)) ofOperators.add(index);
    }
  });
  tokens.forEach((token, open) => {
    const literal = literals.get(token.index);
    const called = at(open - 1) === '(';
    const keyword = at(open - (called ? 2 : 1));
    if (literal && (keyword === 'import' || keyword === (called ? 'require' : 'from')) &&
      (!called || [')', ','].includes(at(open + 2))) &&
      !['.', '?.'].includes(at(open - (called ? 3 : 2)))) imports.push(literal);
    if (token.text !== '(') return;

    let index = open - 1;
    if (at(index) === '>' && at(index - 1) !== '=') index = beforeGenerics(index);
    if (at(index) === '?.') index--;
    const path: string[] = [];
    let last = index;
    for (;; index--) {
      while (at(index) === '!') index--;
      const group = at(index) === ')' ? parens.get(index) : undefined;
      if (group !== undefined && (!/[\w$)\].!?>\u0080-\uffff]$/.test(at(group - 1)) ||
        (['return', 'throw', 'await', 'yield', 'case'].includes(at(group - 1)) && !['.', '?.'].includes(at(group - 2))))) {
        let member = group + 1;
        while (['.', '?.'].includes(at(member + 1)) && NAME.test(at(member + 2))) member += 2;
        if (member + 1 === index || (['as', 'satisfies'].includes(at(member + 1)) &&
          typeEnd(member + 2, index) === index)) index = member;
      }
      if (!NAME.test(at(index))) {
        if (path.length > 0) path.unshift('*');
        break;
      }
      if (path.length === 0) last = index;
      path.unshift(at(index));
      if (at(index - 1) !== '.' && at(index - 1) !== '?.') break;
      index--;
    }
    if (path.length === 0 || (path.length === 1 && (NOT_CALLED.has(path[0]) || ofOperators.has(index))) ||
      at(index - 1) === 'function' || at(index - 1) === 'new') return;
    const close = parens.get(open);
    const after = close === undefined ? '' : at(close + 1);
    const before = at(index - 1);
    const arrow = path[0] === 'async' && (after === '=>' ||
      (after === ':' && (['', '=', '(', ',', '[', 'return', 'default', '=>'].includes(before) ||
        (close !== undefined && [':', 'yield'].includes(before) &&
          at(typeEnd(close + 2, Math.min(tokens.length, close + 500), true)) === '=>'))));
    // A method declaration has a body or a return type, and an async arrow function an arrow or a return type.
    if (path.length === 1 && (arrow || (after === '{' && before !== 'extends') ||
      (after === ':' && BEFORE_METHOD.has(before)))) return;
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
    const node = unwrapExpression(expression) as Node & { name?: Node; expression?: Node };
    if (node.name && node.expression) return [...member(node.expression), node.name.getText()];
    if ('keywordToken' in node && node.name?.getText() === 'meta') return ['import', 'meta'];
    return [NAME.test(node.getText()) && !node.getChildCount() ? node.getText() : '*'];
  }

  for (const [start, end] of scripts) {
    const file = parseSourceFile(name, source.slice(start, end));
    for (const { specifier, node } of findImports(file)) imports.push({ value: specifier, index: start + node.getStart() });
    for (const { expression, arguments: args } of findCalls(file) as CallExpression[]) {
      const callee = unwrapExpression(expression) as Node & { name?: Node };
      const value = member(callee).join('.');
      if (value === '*' || value === 'import' || value === 'super' || value === 'await') continue;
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
export function readFile(path: string, source: string, extra: Record<string, Facet> = {}, typescript?: SourceModule): LintFile & { comments: Range[] } {
  const isSql = path.endsWith('.sql');
  const isCss = /\.css$/i.test(path);
  const lexed = /\.html$/i.test(path) ? lex(source, 'markup', { sites: 'html' }) :
    lex(source, isSql ? 'sql' : isCss ? 'css' : MARKUP_FILE.test(path) ? 'markup' : 'script');
  const { text, strings } = lexed;
  let references: References | undefined;

  function readReferences(): References {
    if (isSql || isCss) return { imports: [], calls: [] };
    if (typescript) try { return parse(path, source, lexed, typescript); } catch (error) {
      // Code nested too deeply for the recursive parser still has its tokens.
      if (!(error instanceof RangeError)) throw error;
    }
    return readTokens(lexed);
  }

  const facets: Record<string, Facet> = {
    ...extra,
    imports: () => (references ??= readReferences()).imports,
    calls: () => (references ??= readReferences()).calls,
    strings: () => strings,
    sqlText: () => isSql ? [{ value: text, index: 0 }] : strings
      .map(entry => ({ ...entry, value: lex(entry.value, 'sql').text })).filter(({ value }) => SQL_STATEMENT.test(value)),
    sqlTables: () => {
      if (isSql) return createdTables(source);
      const built = (references ??= readReferences()).calls.filter(({ value }) => TABLE_BUILDER.test(value))
        .flatMap(({ argument }) => strings.find(({ index }) => index - 1 === argument) ?? []);
      return [...built, ...strings.flatMap(entry => createdTables(entry.value)
        .map(table => ({ value: table.value, index: locate(entry, table.index) })))];
    },
    routes: () => ROUTE_FILE.test(path) ? [{ value: path, index: 0 }] : [],
  };
  const read = new Map<string, Entry[]>();
  const file: LintFile & { comments: Range[] } = {
    path, source, text, comments: lexed.comments,
    facet(name) {
      if (!Object.hasOwn(facets, name)) throw new Error(`No pack registers the facet ${name}`);
      const entries = read.get(name) ?? facets[name](file);
      read.set(name, entries);
      return entries;
    },
  };
  return file;
}

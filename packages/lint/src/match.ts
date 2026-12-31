import { locate, type LintFile } from './facets.js';
import type { Entry } from './lexer.js';

/** Plain data. Every string but a package or a call path is the source of a regular expression. */
export type Matcher =
  /** A package or one of its subpaths. `*` stands for part of a name, as in `@clerk/*`. */
  | { importFrom: string }
  /** The path of a called member, such as `createHmac`. A leading `*.` stands for one or more names. */
  | { call: string }
  | { stringLiteral: string }
  /** The name of a table that SQL or a Drizzle table builder creates, in any case. */
  | { sqlTable: string }
  /** SQL files and strings that start with a SQL statement, in any case. */
  | { sqlText: string }
  /** The path of a SvelteKit, Next or Astro route file. */
  | { routeFile: string }
  /** Text outside comments, in any case. In `all`, the other matchers say where the finding is. */
  | { fileMentions: string }
  | { any: Matcher[] }
  | { all: Matcher[] }
  | { not: Matcher };

export function usesSourceParser(matcher: Matcher): boolean {
  if ('any' in matcher || 'all' in matcher) return ('any' in matcher ? matcher.any : matcher.all).some(usesSourceParser);
  return 'not' in matcher ? usesSourceParser(matcher.not) : 'call' in matcher || 'importFrom' in matcher || 'sqlTable' in matcher;
}

/** What matched, or null. */
type Test = (file: LintFile) => { found: Entry[]; context?: boolean } | null;
const FACETS: Record<string, [facet: string, flags: string]> = {
  importFrom: ['imports', ''], call: ['calls', ''], stringLiteral: ['strings', 'g'], sqlTable: ['sqlTables', 'i'],
  sqlText: ['sqlText', 'gi'], routeFile: ['routes', ''], fileMentions: ['text', 'gi'],
};

function wildcard(text: string, star: string): string {
  return text.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join(star);
}

/** Prepares a matcher once. It throws for an unknown kind or an invalid pattern. */
export function compile(matcher: Matcher): Test {
  const [[kind, value], ...others] = Object.entries(matcher) as [string, unknown][];
  if (others.length > 0) throw new Error(`A matcher has one kind, not ${Object.keys(matcher).join(' and ')}`);
  if (kind === 'not') {
    const test = compile(value as Matcher);
    return file => test(file) ? null : { found: [], context: true };
  }
  if (kind === 'any' || kind === 'all') {
    const tests = (value as Matcher[]).map(compile);
    return file => {
      const results = tests.map(test => test(file));
      const matched = results.filter(result => result !== null);
      if (matched.length === 0 || (kind === 'all' && matched.length < results.length)) return null;
      if (kind === 'all') return matched.find(result => !result.context) ?? matched.find(result => result.found.length > 0) ?? matched[0];
      return { found: matched.flatMap(result => result.found), context: matched.every(result => result.context) };
    };
  }
  if (!Object.hasOwn(FACETS, kind) || typeof value !== 'string') throw new Error(`Unknown matcher ${kind}`);
  const [facet, flags] = FACETS[kind];
  if (!flags.includes('g')) {
    // The finding is the whole name, so that two names with one matching part keep separate fingerprints.
    const pattern = new RegExp(kind === 'call' ? `^${wildcard(value, '.+')}$` :
      kind === 'importFrom' ? `^${wildcard(value, '[^/]*')}(?:/|$)` : value, flags);
    return file => {
      const found = file.facet(facet).filter(entry => pattern.test(entry.value));
      return found.length > 0 ? { found } : null;
    };
  }
  const pattern = new RegExp(value, flags);
  return file => {
    const entries = facet === 'text' ? [{ value: file.text, index: 0 }] : file.facet(facet);
    const found = entries.flatMap(entry => [...entry.value.matchAll(pattern)]
      .map(match => ({ value: match[0], index: locate(entry, match.index) })));
    return found.length > 0 ? { found, context: facet === 'text' } : null;
  };
}

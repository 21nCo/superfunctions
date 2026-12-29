import type { SourceModule } from '@superfunctions/project/source';
import type { Node } from 'typescript';
import type { LintFile } from './facets.js';
import { lex, type Range } from './lexer.js';

const DISABLE = /^sfs-lint-disable-next-line(?=\s|$)/;
const WITH_ISSUE = /^\s+(\S+)\s+--\s+[A-Z][A-Z0-9]+-\d+$/;

function jsxText(source: string, typescript: SourceModule): Range[] {
  const ranges: Range[] = [];
  const pending: Node[] = [typescript.parseSourceFile('script.tsx', source)];
  while (pending.length) {
    const node = pending.pop()!;
    if ('containsOnlyTriviaWhiteSpaces' in node) ranges.push([node.pos, node.end]);
    node.forEachChild(child => { pending.push(child); });
  }
  return ranges;
}

function directiveTextRanges(source: string, typescript?: SourceModule): Range[] {
  if (typescript) try {
    return jsxText(source, typescript);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  // In lexer-only mode, err on the side of reporting findings if the source could contain JSX.
  return /<\s*(?:[\p{ID_Start}$_]|>)/u.test(lex(source, 'script').code) ? [[0, source.length]] : [];
}

export function readDirectives({ path, source, comments }: LintFile & { comments: Range[] }, typescript?: SourceModule) {
  const disabled = new Map<number, Set<string>>();
  const invalid: { index: number; match: string }[] = [];
  let line = 1;
  let start = 0;
  let jsx: Range[] | undefined;
  for (const [from, to] of comments) {
    const raw = source.slice(from, to);
    const length = raw.startsWith('<!--') ? 4 : raw.startsWith('//') || raw.startsWith('/*') ? 2 : 0;
    if (!length) continue;
    const end = length === 4 ? 3 : raw.startsWith('/*') ? 2 : 0;
    const body = raw.slice(length, raw.length - end).trim().replace(/^(?:\*\s+)*/, '');
    if (!DISABLE.test(body)) continue;
    if (/\.(?:[cm]?js|[jt]sx)$/.test(path)) {
      jsx ??= directiveTextRanges(source, typescript);
      if (jsx.some(([begin, end]) => from >= begin && from < end)) continue;
    }
    const key = WITH_ISSUE.exec(body.slice('sfs-lint-disable-next-line'.length))?.[1];
    if (!key) {
      invalid.push({ index: from, match: body });
      continue;
    }
    for (let index = source.indexOf('\n', start); index !== -1 && index < to; index = source.indexOf('\n', index + 1)) line++;
    start = to;
    const rules = disabled.get(line + 1) ?? new Set<string>();
    rules.add(key);
    disabled.set(line + 1, rules);
  }
  return { disabled, invalid };
}

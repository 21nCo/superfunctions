import type { SourceModule } from '@superfunctions/project/source';
import type { JsxOpeningLikeElement, Node } from 'typescript';
import type { LintFile } from './facets.js';
import { blank, lex, type Range } from './lexer.js';

const DISABLE = /^sfs-lint-disable-next-line(?=\s|$)/;
const WITH_ISSUE = /^\s+(\S+)\s+--\s+[A-Z][A-Z0-9]+-\d+$/;
export const SCRIPT_DIRECTIVES = /\.(?:[cm]?js|[jt]sx)$/;

function jsxLiteralRanges(source: string, typescript: SourceModule): Range[] {
  const ranges: Range[] = [];
  const pending: Node[] = [typescript.parseSourceFile('script.tsx', source)];
  while (pending.length) {
    const node = pending.pop()!;
    if ('containsOnlyTriviaWhiteSpaces' in node) ranges.push([node.pos, node.end]);
    if ('attributes' in node) {
      for (const attribute of (node as JsxOpeningLikeElement).attributes?.properties ?? []) {
        const value = 'initializer' in attribute ? attribute.initializer : undefined;
        if (!value || !('text' in value)) continue;
        const start = value.getStart() + 1;
        if (start < value.end - 1) ranges.push([start, value.end - 1]);
      }
    }
    node.forEachChild(child => { pending.push(child); });
  }
  return ranges;
}

function scriptDirectives(source: string, typescript?: SourceModule): Range[] {
  if (typescript) try {
    source = blank(source, jsxLiteralRanges(source, typescript));
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  return lex(source, 'script', { jsx: true }).comments;
}

export function readDirectives({ path, source, comments }: LintFile & { comments: Range[] }, typescript?: SourceModule) {
  const disabled = new Map<number, Set<string>>();
  const invalid: { index: number; match: string }[] = [];
  let line = 1;
  let start = 0;
  if (!source.includes('sfs-lint-disable-next-line')) return { disabled, invalid };
  if (SCRIPT_DIRECTIVES.test(path)) comments = scriptDirectives(source, typescript);
  for (const [from, to] of comments) {
    const raw = source.slice(from, to);
    const lineComment = raw.startsWith('//') || (path.endsWith('.sql') && raw.startsWith('--'));
    const length = raw.startsWith('<!--') ? 4 : lineComment || raw.startsWith('/*') ? 2 : 0;
    if (!length) continue;
    const end = length === 4 ? 3 : raw.startsWith('/*') ? 2 : 0;
    const body = raw.slice(length, raw.length - end).trim().replace(/^(?:\*\s+)*/, '');
    if (!DISABLE.test(body)) continue;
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

import type { LintFile } from './facets.js';
import type { Range } from './lexer.js';

const DISABLE = /^sfs-lint-disable-next-line(?=\s|$)/;
const WITH_ISSUE = /^\s+(\S+)\s+--\s+[A-Z][A-Z0-9]+-\d+$/;

export function readDirectives({ source, comments }: LintFile & { comments: Range[] }) {
  const disabled = new Map<number, Set<string>>();
  const invalid: { index: number; match: string }[] = [];
  let line = 1;
  let start = 0;
  for (const [from, to] of comments) {
    const raw = source.slice(from, to);
    const length = raw.startsWith('<!--') ? 4 : raw.startsWith('//') || raw.startsWith('/*') ? 2 : 0;
    if (!length) continue;
    const end = length === 4 ? 3 : raw.startsWith('/*') ? 2 : 0;
    const body = raw.slice(length, raw.length - end).trim().replace(/^\*\s+/, '');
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

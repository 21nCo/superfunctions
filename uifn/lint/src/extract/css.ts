import { lex, type Entry, type Range } from '@superfunctions/lint';

export interface StyleDeclaration extends Entry {
  kind: 'declaration';
  property: string;
  valueIndex: number;
  literal: boolean;
}

export interface StyleVariable extends Entry {
  kind: 'variable';
}

export type StyleSite = StyleDeclaration | StyleVariable;

const VARIABLE = /(?<![\w-])[vV][aA][rR]\(\s*(--uifn-[\w-]+)(?=\s*[,)])/g;
const CSS_BOUNDARY = /[;{}()[\]]/g;
const DECLARATION = /^\s*([-a-z][\w-]*)\s*:\s*/i;
const APPLY = /^\s*@apply\s+/;

export function variables({ value, index, offsets }: Entry, arbitrary = false): StyleVariable[] {
  if (!value.includes('--uifn-')) return [];
  if (arbitrary) {
    // Decode Tailwind's spaces without shifting positions or changing a custom property name.
    value = value.replace(/\\[\s\S]|(?<=var\()\s*--[\w-]+|_/gi, token => token === '_' ? ' ' : token);
  }
  return readVariables(lex(value, 'css').code, index, offsets);
}

function readVariables(code: string, start: number, offsets?: number[]): StyleVariable[] {
  return [...code.matchAll(VARIABLE)].map(({ 0: match, 1: value, index }) => {
    const offset = index + match.indexOf(value);
    return { kind: 'variable', value, index: offsets?.[offset] ?? start + offset,
      ...(offsets && { offsets: offsets.slice(offset, offset + value.length + 1) }) };
  });
}

/** Mask Svelte expressions at the same offsets using a marker outside CSS variable names. */
export function maskExpressions(source: string, offset: number, expressions: readonly Range[]): string {
  let masked = '';
  let start = 0;
  for (const [from, to] of expressions) {
    masked += source.slice(start, from - offset - 1) + '?' + source.slice(from - offset, to - offset + 1).replace(/[^\r\n]/g, ' ');
    start = to - offset + 1;
  }
  return masked + source.slice(start);
}

/** Read declarations in a style attribute and @apply in a stylesheet. */
export function cssSites(source: string, offset: number, inline = false, expressions: readonly Range[] = [], offsets?: number[]) {
  const { text, code } = lex(maskExpressions(source, offset, expressions), 'css');
  const classes: Entry[] = [];
  const styles: StyleSite[] = readVariables(code, offset, offsets);
  const at = (index: number) => offsets?.[index] ?? offset + index;
  let depth = 0;
  let start = 0;
  let nextExpression = 0;
  for (const { 0: token, index } of code.matchAll(CSS_BOUNDARY)) {
    if (token === '(' || token === '[') depth++;
    else if (token === ')' || token === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (token === ';' || (!inline && (token === '{' || token === '}')))) {
      finish(index, token !== '{');
      start = index + 1;
    }
  }
  finish(code.length, true);
  return { classes, styles };

  function finish(end: number, allowApply: boolean) {
    if (inline) {
      const statement = text.slice(start, end);
      const prefix = DECLARATION.exec(statement);
      if (!prefix) return;
      const index = start + prefix[0].indexOf(prefix[1]);
      while (nextExpression < expressions.length && expressions[nextExpression][1] < offset + index) nextExpression++;
      const dynamic = nextExpression < expressions.length && expressions[nextExpression][0] - 1 < offset + end;
      const value = source.slice(index, end).trimEnd();
      styles.push({
        kind: 'declaration', property: prefix[1], index: at(index), valueIndex: at(start + prefix[0].length),
        value, literal: !dynamic, ...(offsets && { offsets: offsets.slice(index, index + value.length + 1) }),
      });
    } else if (allowApply) {
      const prefix = APPLY.exec(code.slice(start, end));
      if (!prefix) return;
      // Only consume actual trivia. A quoted arbitrary value is blank in `code`.
      const afterKeyword = start + prefix[0].indexOf('@apply') + '@apply'.length;
      const raw = text.slice(afterKeyword, end);
      const value = raw.trim();
      if (value) classes.push({ value, index: offset + afterKeyword + raw.length - raw.trimStart().length });
    }
  }
}

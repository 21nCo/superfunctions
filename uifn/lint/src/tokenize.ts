export interface ClassToken {
  /** The class as written. */
  raw: string;
  /** Offset in the tokenized string. */
  offset: number;
  /** Variants in source order, without their colons, such as `hover` or `data-[state=open]`. */
  variants: string[];
  important: boolean;
  negative: boolean;
  /** The utility without variants, sign, modifier and arbitrary value: `bg` in `hover:bg-[#fff]/50`. Empty for an arbitrary property. */
  utility: string;
  /** The text in the brackets, without a type hint such as `length:`. */
  value?: string;
  typeHint?: string;
  /** Offset of the value within raw. */
  valueOffset?: number;
  /** The property of `[property:value]`. */
  property?: string;
  /** The text after the slash, such as `50`. */
  modifier?: string;
  /** What to keep around a replacement: variants and a leading `!`, then the modifier and a trailing `!`. */
  before: string;
  after: string;
}

const SPACE = /\s/;
const TYPE_HINT = /^([a-z][a-z-]*):/;

/** Splits a class string into Tailwind classes in one pass. Quotes outside brackets separate classes too. */
export function tokenize(text: string): ClassToken[] {
  const tokens: ClassToken[] = [];
  for (let index = 0; index < text.length; index++) {
    if (SPACE.test(text[index]) || '"\'`'.includes(text[index])) continue;
    const start = index;
    const variants: string[] = [];
    let core = start;
    let slash = -1;
    let bracket = -1;
    let depth = 0;
    let quote = '';
    for (; index < text.length && !SPACE.test(text[index]); index++) {
      const char = text[index];
      if (char === '\\') {
        if (index + 1 < text.length && !SPACE.test(text[index + 1])) index++;
      } else if (quote) {
        if (char === quote) quote = '';
      } else if ('"\'`'.includes(char)) {
        if (depth === 0) break;
        quote = char;
      } else if (char === '[' || char === '(') {
        if (depth === 0 && char === '[' && slash === -1) bracket = index;
        depth++;
      } else if (char === ']' || char === ')') {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0 && char === ':') {
        variants.push(text.slice(core, index));
        core = index + 1;
        slash = bracket = -1;
      } else if (depth === 0 && char === '/' && slash === -1) {
        slash = index;
      }
    }
    const token = read(text, { start, core, slash, bracket, end: index }, variants);
    if (token) tokens.push(token);
  }
  return tokens;
}

function read(
  text: string,
  { start, core, slash, bracket, end }: { start: number; core: number; slash: number; bracket: number; end: number },
  variants: string[],
): ClassToken | undefined {
  const suffix = end > core && text[end - 1] === '!' ? 1 : 0;
  let from = core;
  if (text[from] === '!') from++;
  const important = suffix === 1 || from > core;
  const before = text.slice(start, from);
  const negative = text[from] === '-';
  if (negative) from++;
  const to = slash === -1 ? end - suffix : slash;
  if (to <= from) return undefined;

  const token: ClassToken = {
    raw: text.slice(start, end), offset: start, variants, important, negative, utility: text.slice(from, to), before, after: text.slice(to, end),
  };
  if (slash !== -1) token.modifier = text.slice(slash + 1, end - suffix);
  if (bracket < from || bracket >= to || text[to - 1] !== ']') return token;
  const inner = text.slice(bracket + 1, to - 1);
  if (bracket === from) {
    const colon = inner.indexOf(':');
    if (colon > 0) Object.assign(token, { utility: '', property: inner.slice(0, colon), value: inner.slice(colon + 1), valueOffset: bracket - start + colon + 2 });
  } else if (text[bracket - 1] === '-') {
    token.utility = text.slice(from, bracket - 1);
    const hint = TYPE_HINT.exec(inner);
    if (hint) token.typeHint = hint[1];
    token.value = inner.slice(hint?.[0].length ?? 0);
    token.valueOffset = bracket - start + 1 + (hint?.[0].length ?? 0);
  }
  return token;
}

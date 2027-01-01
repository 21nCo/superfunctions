import { lex, type Entry, type Lexed, type Range } from '@superfunctions/lint';

const TOKEN = /[\p{ID_Start}$_][\p{ID_Continue}$]*|\d+(?:\.\d+)?|\S/gu;
const WHITESPACE = /\s*/y;
const CLOSE: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

interface Token {
  text: string;
  start: number;
  end: number;
  after: number;
  literal?: Entry;
}

export interface Property {
  name: string;
  index: number;
  range: Range;
  literal?: Entry;
  static: boolean;
}

/** Reads just literals, balanced containers and their comma-separated items. */
export function scriptSites({ code, strings }: Lexed) {
  const tokens: Token[] = [];
  const starts = new Map<number, number>();
  const ends = new Map<number, number>();
  const opening: number[] = [];
  const templateEnds = new Map<number, number>();
  const literals = new Map(strings.map(entry => [entry.index - 1, entry]));
  const pattern = new RegExp(TOKEN);
  for (let match = pattern.exec(code); match; match = pattern.exec(code)) {
    const { 0: text, index: start } = match;
    const literal = literals.get(start);
    const index = tokens.length;
    if (literal) {
      const close = literal.offsets?.at(-1) ?? literal.index + literal.value.length;
      if (text === '`') templateEnds.set(close, index);
      else pattern.lastIndex = close + 1;
    }
    const end = pattern.lastIndex;
    tokens.push({ text, start, end, literal, after: index + 1 });
    starts.set(start, index);
    ends.set(end, index + 1);
    const template = templateEnds.get(start);
    if (template !== undefined) tokens[template].after = index + 1;
    if (Object.hasOwn(CLOSE, text)) opening.push(index);
    const last = opening.at(-1);
    if (last !== undefined && CLOSE[tokens[last].text] === text) {
      tokens[last].after = index + 1;
      opening.pop();
    }
  }

  function inside([start, end]: Range): Range | undefined {
    WHITESPACE.lastIndex = start;
    WHITESPACE.test(code);
    const first = starts.get(WHITESPACE.lastIndex);
    while (end > start && /\s/.test(code[end - 1])) end--;
    const after = ends.get(end);
    if (first !== undefined && after !== undefined && first < after) return [first, after];
  }

  function* items(start: number, end: number): Generator<Range> {
    let first = start;
    for (let index = start; index < end; index = tokens[index].after) {
      if (tokens[index].text !== ',') continue;
      if (index > first) yield [first, index];
      first = index + 1;
    }
    if (first < end) yield [first, end];
  }

  function isContainer(first: number, after: number, text: string): boolean {
    return after > first + 1 && tokens[first].text === text && tokens[first].after === after;
  }

  function* keys(first: number, after: number): Generator<{ key: Token; value: Range }> {
    if (!isContainer(first, after, '{')) return;
    for (const [start, end] of items(first + 1, after - 1)) {
      const key = tokens[start];
      if (tokens[start + 1]?.text !== ':' || start + 2 >= end) continue;
      if (key.literal ? key.text !== '`' : /^[\p{ID_Start}$_]/u.test(key.text)) yield { key, value: [start + 2, end] };
    }
  }

  function classes(first: number, after: number, containers: boolean, found: Entry[]) {
    const pending: Range[] = [[first, after]];
    while (pending.length) {
      const [start, end] = pending.pop()!;
      const literal = tokens[start].literal;
      if (literal && end === tokens[start].after) found.push(literal);
      else if (containers && isContainer(start, end, '[')) {
        for (const item of items(start + 1, end - 1)) pending.push(item);
      } else if (containers) {
        for (const { key } of keys(start, end)) found.push(key.literal ?? { value: key.text, index: key.start });
      }
    }
  }

  function recipe(first: number, after: number, found: Entry[]) {
    for (const { key, value: [start, end] } of keys(first, after)) {
      switch (key.literal?.value ?? key.text) {
        case 'base':
          classes(start, end, true, found);
          break;
        case 'slots':
          for (const { value: [from, to] } of keys(start, end)) classes(from, to, true, found);
          break;
        case 'variants':
          for (const { value: [from, to] } of keys(start, end)) {
            for (const { value: [begin, finish] } of keys(from, to)) classes(begin, finish, true, found);
          }
          break;
        case 'compoundVariants':
        case 'compoundSlots':
          if (isContainer(start, end, '[')) for (const [from, to] of items(start + 1, end - 1)) {
            for (const { key: property, value: [begin, finish] } of keys(from, to)) {
              if (/^class(?:Name)?$/.test(property.literal?.value ?? property.text)) classes(begin, finish, true, found);
            }
          }
          break;
      }
    }
  }

  return {
    helperClasses(helpers: ReadonlySet<string>) {
      const found: Entry[] = [];
      for (let index = 0; index < tokens.length; index++) {
        const { text, literal } = tokens[index];
        const open = tokens[index + 1];
        const previous = tokens[index - 1]?.text;
        if (literal || !helpers.has(text) || open?.text !== '(' || open.after === index + 2 ||
          previous === '.' || previous === 'function' || previous === 'new') continue;
        for (const [from, to] of items(index + 2, open.after - 1)) {
          if ((text === 'cva' || text === 'tv') && isContainer(from, to, '{')) recipe(from, to, found);
          else classes(from, to, true, found);
        }
      }
      return found;
    },
    classExpression(range: Range, containers = false) {
      const found: Entry[] = [];
      const span = inside(range);
      if (span) classes(...span, containers, found);
      return found;
    },
    styleObject(range: Range): Property[] {
      const span = inside(range);
      if (!span) return [];
      return [...keys(...span)].map(({ key, value: [start, end] }) => {
        const value = tokens[start];
        const literal = end === value.after ? value.literal : undefined;
        return {
          name: key.literal?.value ?? key.text, index: key.literal?.index ?? key.start,
          range: [value.start, tokens[end - 1].end], literal,
          static: literal ? value.text !== '`' || !literal.value.includes('${}') :
            (end === start + 1 && /^\d/.test(value.text)) ||
            (end === start + 2 && /^[+-]$/.test(value.text) && /^\d/.test(tokens[start + 1].text)),
        };
      });
    },
    literal(range: Range): Entry | undefined {
      const span = inside(range);
      if (span && span[1] === tokens[span[0]].after) return tokens[span[0]].literal;
    },
  };
}

export function vueClassExpression(value: string, offset: number): Entry[] {
  const lexed = lex(value, 'script');
  return scriptSites(lexed).classExpression([0, value.length], true).map(entry => ({
    value: entry.value,
    index: offset + entry.index,
    ...(entry.offsets && { offsets: entry.offsets.map(index => offset + index) }),
  }));
}

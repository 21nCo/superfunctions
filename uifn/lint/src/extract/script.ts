import { lex, type Entry, type Lexed, type Range } from '@superfunctions/lint';

const DIGITS = /\d(?:_?\d)*/.source;
const DECIMAL = `${DIGITS}(?:\\.(?:${DIGITS})?)?|(?<!\\.)\\.${DIGITS}`;
const NUMBER = [
  /0(?:[xX][\da-fA-F](?:_?[\da-fA-F])*|[bB][01](?:_?[01])*|[oO][0-7](?:_?[0-7])*)n?/.source,
  /(?:0|[1-9](?:_?\d)*)n/.source,
  `(?:${DECIMAL})(?:[eE][+-]?${DIGITS})?`,
].join('|');
const TOKEN = new RegExp([
  /[\p{ID_Start}$_][\p{ID_Continue}$]*/u.source,
  NUMBER,
  /&&|\|\||\?\?|\?\.(?!\d)|\S/.source,
].join('|'), 'gu');
const NUMBER_START = /^(?:\d|\.\d)/;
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
  literals: Entry[];
  static: boolean;
}

type ClassObjects = 'none' | 'keys' | 'values';

/** Reads just literals, balanced containers and their comma-separated items. */
export function scriptSites({ code, strings }: Lexed) {
  const tokens: Token[] = [];
  const starts = new Map<number, number>();
  const ends = new Map<number, number>();
  const opening: number[] = [];
  const questions: number[][] = [[]];
  const conditionalEnds = new Map<number, number>();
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
    const last = opening.at(-1);
    if (last !== undefined && CLOSE[tokens[last].text] === text) {
      tokens[last].after = index + 1;
      opening.pop();
      questions.pop();
    } else if (Object.hasOwn(CLOSE, text)) {
      opening.push(index);
      questions.push([]);
    } else {
      const pending = questions[opening.length];
      if (text === '?') pending.push(index);
      else if (text === ':') {
        const question = pending.pop();
        if (question !== undefined) conditionalEnds.set(question, index);
      } else if (text === ',' || text === ';') pending.length = 0;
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

  function* keys(first: number, after: number, shorthand = false): Generator<{ key: Token; value: Range }> {
    if (!isContainer(first, after, '{')) return;
    for (const [start, end] of items(first + 1, after - 1)) {
      const key = tokens[start];
      const identifier = /^[\p{ID_Start}$_]/u.test(key.text);
      if (shorthand && identifier && end === start + 1) yield { key, value: [end, end] };
      else if (tokens[start + 1]?.text === ':' && start + 2 < end &&
          (identifier || NUMBER_START.test(key.text) || (key.literal && key.text !== '`'))) {
        yield { key, value: [start + 2, end] };
      }
    }
  }

  /** Return only possible result operands, skipping conditions and non-result subexpressions. */
  function resultParts(start: number, end: number): Range[] {
    if (isContainer(start, end, '(')) return [[start + 1, end - 1]];
    let operand = start;
    const parts: Range[] = [];
    for (let index = start; index < end; index = tokens[index].after) {
      const { text } = tokens[index];
      if (text === '?') {
        const colon = conditionalEnds.get(index);
        return colon !== undefined && colon < end ? [[index + 1, colon], [colon + 1, end]] : [];
      }
      if (text === '&&') operand = index + 1;
      else if (text === '||' || text === '??') {
        parts.push([operand, index]);
        operand = index + 1;
      }
    }
    if (parts.length === 0 && operand === start) return [];
    parts.push([operand, end]);
    return parts;
  }

  function* results(first: number, after: number): Generator<Range> {
    const pending: Range[] = [[first, after]];
    while (pending.length) {
      const [start, end] = pending.pop()!;
      if (start >= end) continue;
      const parts = resultParts(start, end);
      if (parts.length) for (const part of parts) pending.push(part);
      else yield [start, end];
    }
  }

  function* substitutions(literal: Entry): Generator<Range> {
    if (!literal.offsets || code[literal.index - 1] !== '`') return;
    for (const { index } of literal.value.matchAll(/\$\{\}/g)) {
      const source = literal.offsets[index];
      if (!code.startsWith('${', source)) continue;
      const open = starts.get(source + 1);
      if (open !== undefined) yield [open + 1, tokens[open].after - 1];
    }
  }

  function resultLiterals(first: number, after: number): Entry[] {
    const found: Entry[] = [];
    const pending: Range[] = [[first, after]];
    while (pending.length) {
      for (const [start, end] of results(...pending.pop()!)) {
        const { literal, after } = tokens[start];
        if (!literal || end !== after) continue;
        found.push(literal);
        for (const span of substitutions(literal)) pending.push(span);
      }
    }
    return found;
  }

  function isStaticValue(start: number, end: number): boolean {
    const value = tokens[start];
    const literal = end === value.after ? value.literal : undefined;
    if (literal) return value.text !== '`' || !literal.value.includes('${}');
    return (end === start + 1 && NUMBER_START.test(value.text)) ||
      (end === start + 2 && /^[+-]$/.test(value.text) && NUMBER_START.test(tokens[start + 1].text));
  }

  function classes(first: number, after: number, objects: ClassObjects, found: Entry[]) {
    const pending: Range[] = [[first, after]];
    while (pending.length) {
      for (const [start, end] of results(...pending.pop()!)) {
        const literal = tokens[start].literal;
        if (literal && end === tokens[start].after) {
          found.push(literal);
          for (const span of substitutions(literal)) pending.push(span);
        } else if (objects !== 'none' && isContainer(start, end, '[')) {
          for (const item of items(start + 1, end - 1)) pending.push(item);
        } else if (objects === 'keys') {
          for (const { key } of keys(start, end, true)) found.push(key.literal ?? { value: key.text, index: key.start });
        } else if (objects === 'values') {
          for (const { value } of keys(start, end)) pending.push(value);
        }
      }
    }
  }

  function recipe(first: number, after: number, helper: 'cva' | 'tv', found: Entry[]) {
    const variantObjects = helper === 'tv' ? 'values' : 'keys';
    for (const { key, value: [start, end] } of keys(first, after)) {
      switch (key.literal?.value ?? key.text) {
        case 'base':
          classes(start, end, 'keys', found);
          break;
        case 'slots':
          for (const { value: [from, to] } of keys(start, end)) classes(from, to, 'keys', found);
          break;
        case 'variants':
          for (const { value: [from, to] } of keys(start, end)) {
            for (const { value: [begin, finish] } of keys(from, to)) classes(begin, finish, variantObjects, found);
          }
          break;
        case 'compoundVariants':
        case 'compoundSlots':
          if (isContainer(start, end, '[')) for (const [from, to] of items(start + 1, end - 1)) {
            for (const { key: property, value: [begin, finish] } of keys(from, to)) {
              if (/^class(?:Name)?$/.test(property.literal?.value ?? property.text)) classes(begin, finish, variantObjects, found);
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
        const previous = tokens[index - 1]?.text;
        if (literal || !helpers.has(text) || previous === '.' || previous === '?.' || previous === 'function' || previous === 'new') continue;
        const openIndex = index + (tokens[index + 1]?.text === '?.' ? 2 : 1);
        const open = tokens[openIndex];
        if (open?.text !== '(' || open.after === openIndex + 1) continue;
        const start = openIndex + 1;
        for (const [from, to] of items(start, open.after - 1)) {
          if ((text === 'tv' || (text === 'cva' && from > start)) && isContainer(from, to, '{')) recipe(from, to, text, found);
          else classes(from, to, 'keys', found);
        }
      }
      return found;
    },
    classExpression(range: Range, containers = false) {
      const found: Entry[] = [];
      const span = inside(range);
      if (span) classes(...span, containers ? 'keys' : 'none', found);
      return found;
    },
    styleObject(range: Range): Property[] {
      const span = inside(range);
      if (!span) return [];
      return [...keys(...span, true)].map(({ key, value: [start, end] }) => {
        const name = key.literal?.value ?? key.text;
        const index = key.literal?.index ?? key.start;
        if (start === end) return { name, index, range: [key.start, key.end], literals: [], static: false };
        return {
          name, index, range: [tokens[start].start, tokens[end - 1].end],
          literals: resultLiterals(start, end), static: isStaticValue(start, end),
        };
      });
    },
    isStaticExpression(range: Range): boolean {
      const span = inside(range);
      return span !== undefined && isStaticValue(...span);
    },
    literal(range: Range): Entry | undefined {
      const span = inside(range);
      if (span && span[1] === tokens[span[0]].after) return tokens[span[0]].literal;
    },
    expressionLiterals(range: Range): Entry[] {
      const span = inside(range);
      return span ? resultLiterals(...span) : [];
    },
  };
}

export function vueExpressionClasses({ value, index, offsets }: Entry, helpers: ReadonlySet<string>, classBinding: boolean): Entry[] {
  const sites = scriptSites(lex(value, 'script'));
  const at = (position: number) => offsets?.[position] ?? index + position;
  const classes = classBinding ? sites.classExpression([0, value.length], true) : [];
  return classes.concat(sites.helperClasses(helpers)).map(entry => ({
    value: entry.value,
    index: at(entry.index),
    ...(entry.offsets || offsets ? {
      offsets: entry.offsets?.map(at) ?? offsets?.slice(entry.index, entry.index + entry.value.length + 1),
    } : {}),
  }));
}

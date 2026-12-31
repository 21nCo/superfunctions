import type { ClassToken } from './tokenize';

/** Reads an arbitrary value as CSS, where Tailwind writes a space as `_`. */
export function normalize(value: string): string {
  return value.replace(/\\_|_/g, (match) => match === '_' ? ' ' : '_')
    .replace(/\s+/g, ' ').replace(/ ?([,()/]) ?/g, '$1').trim();
}

export interface Measure {
  /** Pixels for a length, with 16 pixels to a rem or em. */
  amount: number;
  isLength: boolean;
}

export function measure(value: string): Measure | undefined {
  const [, amount, unit] = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(px|rem|em)?$/.exec(value) ?? [];
  if (amount === undefined) return undefined;
  return { amount: Number(amount) * (unit === 'rem' || unit === 'em' ? 16 : 1), isLength: unit !== undefined };
}

export const COLOR_UTILITY = new RegExp('^(?:bg|text|border(?:-(?:[xytrblse]|[bi][se]))?|divide|outline|ring|ring-offset|inset-ring|fill|stroke|' +
  'shadow|inset-shadow|drop-shadow|text-shadow|accent|caret|decoration|placeholder|from|via|to)$');
const COLOR_PROPERTY = /color|background|border|outline|fill|stroke|shadow/;
const NOT_COLOR = /'[^']*'|"[^"]*"|url\([^()]*\)/g;
const COLOR_FUNCTION = '(?:rgba?|hsla?|oklch|oklab|color)\\(';
const COLOR_LITERAL = new RegExp(`(?<![\\w-])(?:#(?:[\\da-f]{8}|[\\da-f]{6}|[\\da-f]{3,4})(?![\\w-])|${COLOR_FUNCTION})`);
const COLOR_NAME = /(?<![\w-])(?:white|black)(?![\w-])/;
const ONLY_COLOR = new RegExp(`^(?:#[\\da-f]+|white|black|${COLOR_FUNCTION}[^()]*(?:\\([^()]*\\)[^()]*)*\\))$`);

/** Tells whether an arbitrary value has a colour literal in it, or is nothing else. */
export function colorIn({ utility, property, value = '' }: ClassToken): 'part' | 'whole' | undefined {
  const text = normalize(value).toLowerCase().replace(NOT_COLOR, ' ');
  const takesColor = property === undefined ? COLOR_UTILITY.test(utility) : COLOR_PROPERTY.test(property);
  if (!COLOR_LITERAL.test(text) && !(takesColor && COLOR_NAME.test(text))) return undefined;
  return ONLY_COLOR.test(text) ? 'whole' : 'part';
}

/** The variable that a value consists of, with or without `var()`. */
export function onlyVariable(value: string): { name: string; hasFallback: boolean } | undefined {
  const text = normalize(value);
  const inner = text.startsWith('var(') && text.endsWith(')') ? text.slice(4, -1) : text;
  const [name] = /^--[\w-]+/.exec(inner) ?? [];
  if (name === undefined || (inner.length > name.length && inner[name.length] !== ',')) return undefined;
  // Reject `var(--a,1px) var(--b)`, whose first call closes before the end.
  let depth = 0;
  for (const char of inner) {
    if (char === '(') depth++;
    if (char === ')' && --depth < 0) return undefined;
  }
  return { name, hasFallback: inner.length > name.length };
}

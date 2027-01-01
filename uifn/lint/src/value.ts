import type { ClassToken } from './tokenize';

/** Reads an arbitrary value as CSS, where Tailwind writes a space as `_`. */
export function normalize(value: string): string {
  return value.replace(/\\_|_/g, (match) => match === '_' ? ' ' : '_')
    .replace(/\s+/g, ' ').replace(/ ?([,()/]) ?/g, '$1').trim();
}

/** Convert the comparable length units using the manifest's 16px root. */
export function pixels(value: string): number | undefined {
  const [, number, unit] = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(px|rem)$/i.exec(value) ?? [];
  const amount = Number(number) * (unit?.toLowerCase() === 'rem' ? 16 : 1);
  return Number.isFinite(amount) ? amount : undefined;
}

export const COLOR_UTILITY = /^(?:bg|text|border(?:-[xytrblse])?|divide|outline|ring|ring-offset|fill|stroke|shadow|drop-shadow|accent|caret|decoration|placeholder|from|via|to)$/;
const COLOR_PROPERTY = /^(?:color|background-color|border-color|outline-color|fill|stroke)$/;
const NEGATIVE_UTILITY = /^(?:m[belrstxy]?|space-[xy]|(?:inset|translate)(?:-[xyse])?|top|right|bottom|left|start|end|z|order|tracking)$/;

export function colorSlot({ utility, property, typeHint }: ClassToken): boolean {
  if (property !== undefined) return COLOR_PROPERTY.test(property);
  return COLOR_UTILITY.test(utility) && (typeHint === undefined || typeHint === 'color');
}

export function keepsAffixes({ negative, modifier, property }: ClassToken, utility: string, color: boolean): boolean {
  if (negative && (property !== undefined || color || !NEGATIVE_UTILITY.test(utility))) return false;
  if (modifier === undefined) return true;
  if (color) return /^(?:\d{1,2}|100|\[(?:\d*\.\d+|[01]|\d{1,2}%|100%)\])$/.test(modifier);
  return property === undefined && utility === 'text' && (/^\d+$/.test(modifier) || (modifier.startsWith('[') && modifier.endsWith(']') && pixels(modifier.slice(1, -1)) !== undefined));
}

const NOT_COLOR = /'[^']*'|"[^"]*"|url\([^()]*\)/g;
const COLOR_FUNCTION = '(?:rgba?|hsla?|oklch|oklab|color)\\(';
const COLOR_LITERAL = new RegExp(`(?<![\\w-])(?:#(?:[\\da-f]{8}|[\\da-f]{6}|[\\da-f]{3,4})(?![\\w-])|${COLOR_FUNCTION})`);
const COLOR_NAME = /(?<![\w-])(?:white|black)(?![\w-])/;
const ONLY_COLOR = new RegExp(`^(?:#[\\da-f]+|white|black|${COLOR_FUNCTION}[^()]*(?:\\([^()]*\\)[^()]*)*\\))$`);

/** Tells whether an arbitrary value has a colour literal in it, or is nothing else. */
export function colorIn(token: ClassToken): 'part' | 'whole' | undefined {
  const text = normalize(token.value ?? '').toLowerCase().replace(NOT_COLOR, ' ');
  const takesColor = colorSlot(token);
  if (!COLOR_LITERAL.test(text) && !(takesColor && COLOR_NAME.test(text))) return undefined;
  return ONLY_COLOR.test(text) ? 'whole' : 'part';
}

/** The variable that a value consists of. */
export function onlyVariable(value: string): { name: string; hasFallback: boolean } | undefined {
  if (!value.startsWith('var(') || !value.endsWith(')')) return undefined;
  const inner = value.slice(4, -1);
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

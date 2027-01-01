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
export type Kind = 'color' | 'spacing' | 'radius' | 'fontSize' | 'fontFamily' | 'fontWeight' | 'lineHeight' | 'shadow' | 'tracking';

const PROPERTIES: Partial<Record<string, Kind>> = {
  color: 'color', 'background-color': 'color', 'border-color': 'color', 'outline-color': 'color', fill: 'color', stroke: 'color',
  'font-size': 'fontSize', 'font-weight': 'fontWeight', 'font-family': 'fontFamily', 'line-height': 'lineHeight',
  'letter-spacing': 'tracking', 'border-radius': 'radius', 'box-shadow': 'shadow',
};

/** The scale of a utility whose value has not been read yet. */
export function utilityKind(utility: string): Kind | undefined {
  if (/^(?:[pm][belrstxy]?|gap(?:-[xy])?|space-[xy]|(?:min-|max-)?[wh]|size)$/.test(utility)) return 'spacing';
  if (/^rounded(?:-|$)/.test(utility)) return 'radius';
  if (/^(?:fill|accent|caret)$/.test(utility)) return 'color';
  if (utility === 'leading') return 'lineHeight';
  if (utility === 'tracking') return 'tracking';
  return undefined;
}

export function valueKind({ property, typeHint, value = '' }: ClassToken, utility: string): Kind | undefined {
  if (property !== undefined) return Object.hasOwn(PROPERTIES, property) ? PROPERTIES[property] :
    /^(?:padding|margin|gap|(?:min-|max-)?(?:height|width))$/.test(property) ? 'spacing' : undefined;
  const numeric = /^(?:[+-]?(?:\d|\.\d)|(?:calc|min|max|clamp)\()/.test(value);
  if (typeHint === 'color') return COLOR_UTILITY.test(utility) ? 'color' : undefined;
  if (utility === 'text' && (typeHint === 'length' || (typeHint === undefined && numeric))) return 'fontSize';
  if (utility === 'font') {
    if (typeHint === 'number' || (typeHint === undefined && numeric)) return 'fontWeight';
    if (typeHint === 'family-name' || typeHint === 'generic-name' || (typeHint === undefined && !value.startsWith('var('))) return 'fontFamily';
  }
  if (utility === 'shadow') {
    if (typeHint === 'shadow' || (typeHint === undefined && numeric)) return 'shadow';
  }
  if (typeHint === undefined && COLOR_UTILITY.test(utility) &&
      (/^(?:#|rgba?\(|hsla?\(|oklch\(|oklab\(|color(?:-mix)?\(|white$|black$|inherit$|currentcolor$|transparent$)/i.test(value) ||
        (value.startsWith('var(') && !/^(?:drop-)?shadow$/.test(utility)))) return 'color';
  return typeHint === undefined || typeHint === 'length' ? utilityKind(utility) : undefined;
}

/** Utilities in a group can compete in the cascade, including when their variants differ. */
export function cascadeGroup({ property, utility }: ClassToken): string | undefined {
  if (property !== undefined) return '*';
  if (/^p[belrstxy]?(?:-|$)/.test(utility)) return 'padding';
  if (/^m[belrstxy]?(?:-|$)/.test(utility)) return 'margin';
  if (/^(?:[wh]|size|(?:min|max)-[wh])(?:-|$)/.test(utility)) return 'size';
  if (/^gap(?:-|$)/.test(utility)) return 'gap';
  if (/^(?:space-[xy]|divide)(?:-|$)/.test(utility)) return 'spacing-between-children';
  if (/^rounded(?:-|$)/.test(utility)) return 'radius';
  if (/^(?:text|font|leading|line-clamp)(?:-|$)/.test(utility)) return 'text';
  if (/^(?:bg|from|via|to)(?:-|$)/.test(utility)) return 'background';
  if (/^(?:shadow|drop-shadow|filter|ring|inset-(?:ring|shadow))(?:-|$)/.test(utility)) return 'shadow';
  return /^(?:border|outline|fill|stroke|accent|caret|decoration|placeholder)(?:-|$)/.exec(utility)?.[0].replace(/-$/, '');
}

const NOT_COLOR = /'[^']*'|"[^"]*"|url\([^()]*\)/g;
const COLOR_FUNCTION = '(?:rgba?|hsla?|oklch|oklab|color)\\(';
const COLOR_LITERAL = new RegExp(`(?<![\\w-])(?:#(?:[\\da-f]{8}|[\\da-f]{6}|[\\da-f]{3,4})(?![\\w-])|${COLOR_FUNCTION})`);
const COLOR_NAME = /(?<![\w-])(?:white|black)(?![\w-])/;
const ONLY_COLOR = new RegExp(`^(?:#[\\da-f]+|white|black|${COLOR_FUNCTION}[^()]*(?:\\([^()]*\\)[^()]*)*\\))$`);

/** Tells whether an arbitrary value has a colour literal in it, or is nothing else. */
export function colorIn(token: ClassToken): 'part' | 'whole' | undefined {
  const text = normalize(token.value ?? '').toLowerCase().replace(NOT_COLOR, ' ');
  const takesColor = valueKind(token, token.utility) === 'color';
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

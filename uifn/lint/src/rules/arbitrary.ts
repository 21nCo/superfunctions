import { utilityOf } from '../catalog';
import { colorSlot, onlyVariable } from '../value';
import type { ClassRule } from './problem';

/** Utilities that place things on the page, where a value rarely has a token. `*` stands for any ending. */
export const LAYOUT_UTILITIES: readonly string[] = ['grid-cols', 'grid-rows', 'aspect', 'z', 'translate-*', 'content'];

export function noArbitraryValue(allowed: readonly string[]): ClassRule {
  const names = new Set(allowed.map((name) => name.replace(/-\*$/, '')));
  const families = allowed.filter((name) => name.endsWith('-*')).map((name) => name.slice(0, -1));

  return (token, catalog) => {
    const { raw, value, property, typeHint } = token;
    if (value === undefined) return undefined;
    const written = property === undefined ? token.utility : `[${property}]`;
    if (names.has(written) || families.some((family) => written.startsWith(family))) return undefined;
    if (onlyVariable(value)?.name.startsWith('--uifn-')) return undefined;

    const suggestion = catalog.nearest(token);
    if (suggestion) return { suggestion, message: `Use ${suggestion.replacement} instead of the arbitrary value ${raw}.` };
    const utility = utilityOf(token);
    const color = colorSlot(token) && (typeHint === 'color' || property !== undefined ||
      /^(?:var\(|inherit$|currentcolor$|transparent$)/i.test(value));
    const size = utility === 'text' && (property === 'font-size' || typeHint === 'length' || /^(?:calc\(|[+-]?(?:\d|\.\d))/.test(value));
    const scale = utility === 'font' && (typeHint === 'number' || /^\d/.test(value)) ? 'font-weight' : property;
    const example = color || size || !colorSlot(token) || (utility === 'shadow' && /^[+-]?\d/.test(value))
      ? catalog.example(utility, color, scale) : undefined;
    return { message: example ?
      `Prefer a named utility such as ${example} for ${raw}.` :
      `No token covers ${raw}. Use a named Tailwind utility, or allow ${written} for this pack.` };
  };
}

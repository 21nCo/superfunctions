import { replaceUtility, utilityOf } from '../catalog';
import { colorIn, onlyVariable } from '../value';
import type { ClassRule } from './problem';
import { isCryptic } from './token-misuse';

/** Utilities that place things on the page, where a value rarely has a token. `*` stands for any ending. */
export const LAYOUT_UTILITIES: readonly string[] = ['grid-cols', 'grid-rows', 'aspect', 'z', 'translate-*', 'content'];

export function noArbitraryValue(allowed: readonly string[]): ClassRule {
  const names = new Set(allowed.map((name) => name.replace(/-\*$/, '')));
  const families = allowed.filter((name) => name.endsWith('-*')).map((name) => name.slice(0, -1));

  return (token, catalog) => {
    const { raw, value, property } = token;
    if (value === undefined) return undefined;
    const written = property === undefined ? token.utility : `[${property}]`;
    if (names.has(written) || families.some((family) => written.startsWith(family))) return undefined;
    // The other rules report colours and UIfn variables.
    const variable = onlyVariable(value);
    if (colorIn(token) === 'whole' || (variable && (variable.name.startsWith('--uifn-') || isCryptic(variable.name)))) return undefined;

    const utility = utilityOf(token);
    // A number here is a width, such as `border-[3px]`, and no token covers those.
    const color = /^[\d.+-]/.test(value) ? undefined : catalog.color(utility);
    const suggestion = catalog.nearest(token) ?? (color === undefined ? undefined : { replacement: replaceUtility(token, color), exact: false });
    if (!suggestion) {
      return { message: `No token covers ${raw}. Use a named Tailwind utility, or allow ${written} for this pack.` };
    }
    return { suggestion, message: `Use ${suggestion.replacement} instead of the arbitrary value ${raw}.` };
  };
}

import { utilityOf } from '../catalog';
import { onlyVariable, valueKind } from '../value';
import type { ClassRule } from './problem';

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

    if (onlyVariable(value)?.name.startsWith('--uifn-')) return undefined;
    const utility = utilityOf(token);
    const kind = valueKind(token, utility);
    const example = catalog.example(utility, kind, value);
    return {
      message: example ? `Arbitrary value in ${raw}.` : `No token covers ${raw}. Use a named Tailwind utility, or allow ${written} for this pack.`,
      example,
      replacement: catalog.exact(token, kind, example),
    };
  };
}

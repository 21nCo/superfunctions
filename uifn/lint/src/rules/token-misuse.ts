import { CRYPTIC_PUBLIC_TOKEN_NAMES } from '@uifn/tokens';
import { replaceUtility, utilityOf, type Catalog, type UtilityEntry } from '../catalog';
import type { ClassToken } from '../tokenize';
import { COLOR_UTILITY, colorSlot, keepsAffixes, onlyVariable } from '../value';
import type { ClassRule, Problem } from './problem';

export function isCryptic(name: string): boolean {
  return name.split('-').some((part) => CRYPTIC_PUBLIC_TOKEN_NAMES.has(part));
}

function isColor({ tokenPath }: UtilityEntry): boolean {
  return tokenPath.startsWith('color.');
}

function advice(message: string, example: string | undefined): Problem {
  return { message: example ? `${message} Prefer a utility such as ${example}.` : message };
}

function replace(message: string, replacement: string, exact = false): Problem {
  return { message: `${message} Use ${replacement}.`, suggestion: { replacement, exact } };
}

function wrongPrefix(token: ClassToken, utility: string, catalog: Catalog, entry: UtilityEntry): Problem {
  const prefix = catalog.prefixOf(utility);
  const message = utility === 'text' && entry.decorativeOnly ?
    `${entry.name} is for decoration only and has too little contrast for text.` : `${entry.name} is not a token for ${prefix ?? token.property ?? utility} utilities.`;
  const example = catalog.example(utility, colorSlot(token));
  const color = colorSlot(token) && (utility !== 'shadow' || token.value === undefined || token.typeHint === 'color');
  if (example && isColor(entry) && color && keepsAffixes(token, utility, true) &&
      (token.value === undefined || !onlyVariable(token.value)?.hasFallback)) {
    const replacement = catalog.color(utility, entry.tokenPath.split('.')[1], utility === 'text' ? ['text', 'solid'] : ['solid']);
    if (replacement) return replace(message, replaceUtility(token, replacement));
  }
  return advice(message, example);
}

// Ignore strings and URLs. Tailwind also accepts subtraction without spaces inside calc().
const VARIABLE = /\\.|"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|url\([^)]*(?:\)|$)|(?:(?<![\w-])|(?<=[)%]-)|(?<=\d[a-z]{0,4}-))var\([_\s]*(--[\w-]+)(?=[,)_\s])/g;

export const tokenMisuse: ClassRule = (token, catalog) => {
  const utility = utilityOf(token);
  const { value } = token;
  if (value === undefined) {
    if (isCryptic(token.utility)) {
      const name = token.utility.split('-').find((part) => CRYPTIC_PUBLIC_TOKEN_NAMES.has(part));
      return advice(`${name} is not a public token name.`, catalog.example(token.utility.split('-', 1)[0]));
    }
    const found = catalog.find(token.utility);
    if (!found) return undefined;
    const { entries, utility } = found;
    const prefix = catalog.prefixOf(utility);
    if (entries.some((entry) => entry.prefixes.includes(prefix ?? '') ||
        (isColor(entry) && COLOR_UTILITY.test(utility) && (utility === 'shadow' || entry.prefixes.includes(catalog.colorPrefix(utility)))))) return undefined;
    return prefix === undefined ? undefined : wrongPrefix({ ...token, utility }, utility, catalog, entries[0]);
  }

  for (const match of value.matchAll(VARIABLE)) {
    const [, name] = match;
    if (!name) continue;
    if (isCryptic(name)) return advice(`${name} is not a public token name.`, catalog.example(utility, colorSlot(token)));
    if (!name.startsWith('--uifn-') || catalog.variables.has(name)) continue;
    const message = `${name} is not a UIfn token.`;
    const meant = catalog.closestVariable(name);
    if (meant === undefined || !keepsAffixes(token, utility, colorSlot(token))) return advice(message, catalog.example(utility, colorSlot(token)));
    const start = token.valueOffset! + match.index + match[0].length - name.length;
    return replace(message, token.raw.slice(0, start) + meant + token.raw.slice(start + name.length));
  }

  const variable = onlyVariable(value);
  if (!variable) return undefined;
  const entry = catalog.byVariable.get(variable.name);
  // A token without a utility, such as a control size, can only be used through its variable.
  if (!entry) return undefined;
  const color = isColor(entry);
  if (token.property === 'background' && color) {
    return advice(`${variable.name} is used in the background shorthand.`, catalog.color('bg'));
  }
  const prefix = color && COLOR_UTILITY.test(utility) ? catalog.colorPrefix(utility) : catalog.prefixOf(utility);
  if (prefix === undefined) return undefined;
  if (!color && /^(?:typography\.(?:family|weight|lineHeight)|elevation\.shadow)\./.test(entry.tokenPath) && entry.prefixes.includes(prefix)) {
    return advice(`${variable.name} has a utility of its own.`, `${utility}-${entry.name}`);
  }
  const fits = color ? colorSlot(token) && (utility !== 'shadow' || token.typeHint === 'color') :
    (token.typeHint === 'length' || /^(?:font-size|padding|margin|gap|(?:min-|max-)?(?:width|height)|border-radius)$/.test(token.property ?? '') ||
      (token.typeHint === undefined && token.property === undefined && !COLOR_UTILITY.test(utility) && utility !== 'font'));
  if (!fits || (!entry.prefixes.includes(prefix) && !(color && utility === 'shadow'))) return wrongPrefix(token, utility, catalog, entry);

  const example = `${utility}-${entry.name}`;
  const message = `${variable.name} has a utility of its own.`;
  if (variable.hasFallback || !keepsAffixes(token, utility, color)) return advice(message, example);
  return replace(message, replaceUtility(token, `${token.negative ? '-' : ''}${example}`),
    entry.name !== 'uifn-focus-ring' && utility !== 'shadow' && token.modifier === undefined);
};

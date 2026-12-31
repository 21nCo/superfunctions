import { CRYPTIC_PUBLIC_TOKEN_NAMES } from '@uifn/tokens';
import { replaceUtility, utilityOf, type Catalog, type Suggestion, type UtilityEntry } from '../catalog';
import type { ClassToken } from '../tokenize';
import { COLOR_UTILITY, onlyVariable } from '../value';
import type { ClassRule, Problem } from './problem';

export function isCryptic(name: string): boolean {
  return name.split('-').some((part) => CRYPTIC_PUBLIC_TOKEN_NAMES.has(part));
}

function roleOf({ tokenPath }: UtilityEntry): string | undefined {
  const [group, role] = tokenPath.split('.');
  return group === 'color' ? role : undefined;
}

/** A utility the manifest allows here, near the role of the token that was used. */
function allowed(token: ClassToken, utility: string, catalog: Catalog, entry?: UtilityEntry): Suggestion | undefined {
  const example = catalog.color(utility, entry && roleOf(entry), utility === 'text' ? ['text', 'solid'] : ['solid']) ?? catalog.example(utility);
  return example === undefined ? undefined : { replacement: replaceUtility(token, `${token.negative ? '-' : ''}${example}`), exact: false };
}

function describe(problem: string, suggestion: Suggestion | undefined): Problem {
  return suggestion ? { suggestion, message: `${problem} Use ${suggestion.replacement}.` } : { message: problem };
}

function wrongPrefix(token: ClassToken, utility: string, catalog: Catalog, entries: UtilityEntry[]): Problem | undefined {
  const prefix = catalog.prefixOf(utility);
  if (prefix === undefined || entries.some(({ prefixes }) => prefixes.includes(prefix))) return undefined;
  const decorative = prefix === 'text-' && entries.find(({ decorativeOnly }) => decorativeOnly);
  return describe(
    decorative ? `${decorative.name} is for decoration only and has too little contrast for text.` : `${entries[0].name} is not a token for ${prefix} utilities.`,
    allowed(token, utility, catalog, entries[0]),
  );
}

export const tokenMisuse: ClassRule = (token, catalog) => {
  const utility = utilityOf(token);
  if (token.value === undefined) {
    if (isCryptic(token.utility)) {
      const [name] = token.utility.split('-').filter((part) => CRYPTIC_PUBLIC_TOKEN_NAMES.has(part));
      return describe(`${name} is not a public token name.`, allowed(token, token.utility.split('-', 1)[0], catalog));
    }
    const found = catalog.find(token.utility);
    return found && wrongPrefix(token, found.utility, catalog, found.entries);
  }

  for (const [name] of token.value.matchAll(/--[\w-]+/g)) {
    if (isCryptic(name)) return describe(`${name} is not a public token name.`, allowed(token, utility, catalog));
    if (!name.startsWith('--uifn-') || catalog.variables.has(name)) continue;
    const meant = catalog.closestVariable(name);
    const entry = meant === undefined ? undefined : catalog.byVariable.get(meant);
    const prefix = catalog.prefixOf(utility);
    if (entry && prefix !== undefined && entry.prefixes.includes(prefix) && onlyVariable(token.value)) {
      return describe(`${name} is not a UIfn variable.`, { replacement: replaceUtility(token, `${token.negative ? '-' : ''}${utility}-${entry.name}`), exact: false });
    }
    return describe(`${name} is not a UIfn variable.`, meant !== undefined && !entry
      ? { replacement: token.raw.replace(name, meant), exact: false }
      : allowed(token, utility, catalog, entry));
  }

  const variable = onlyVariable(token.value);
  const entry = variable && catalog.byVariable.get(variable.name);
  // A token without a utility, such as a control size, can only be used through its variable.
  if (!entry) return undefined;
  const prefix = catalog.prefixOf(utility);
  const isColor = roleOf(entry) !== undefined && COLOR_UTILITY.test(utility);
  if (prefix === undefined ? !isColor : !entry.prefixes.includes(prefix)) return wrongPrefix(token, utility, catalog, [entry]);
  const replacement = replaceUtility(token, `${token.negative ? '-' : ''}${utility}-${entry.name}`);
  return describe(`${variable.name} has a utility of its own.`, { replacement, exact: !variable.hasFallback && token.modifier === undefined });
};

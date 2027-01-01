import { CRYPTIC_PUBLIC_TOKEN_NAMES } from '@uifn/tokens';
import { exampleOf, MAX_NAME, utilityOf, type UtilityEntry } from '../catalog';
import { COLOR_UTILITY, onlyVariable, utilityKind, valueKind, type Kind } from '../value';
import type { ClassRule } from './problem';

const TOKEN_KINDS: Partial<Record<string, Kind>> = {
  color: 'color', space: 'spacing', radius: 'radius', 'elevation.shadow': 'shadow',
  'typography.size': 'fontSize', 'typography.family': 'fontFamily', 'typography.weight': 'fontWeight', 'typography.lineHeight': 'lineHeight',
};

function entryKind({ tokenPath }: UtilityEntry): Kind | undefined {
  const [group, family] = tokenPath.split('.');
  return TOKEN_KINDS[`${group}.${family}`] ?? TOKEN_KINDS[group];
}

function cryptic(name: string): string | undefined {
  return name.split('-').find((part) => CRYPTIC_PUBLIC_TOKEN_NAMES.has(part));
}

// Ignore strings and URLs. Tailwind uses underscores for spaces and accepts subtraction without spaces in calc().
const VARIABLE = /\\.|"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|url\([^)]*(?:\)|$)|(?:(?<![a-zA-Z0-9-])|(?<=[)%]-)|(?<=\d[a-z]{0,4}-))var\([_\s]*(--[\w-]+)(?=[,)_\s])/g;

export const tokenMisuse: ClassRule = (token, catalog) => {
  const { value } = token;
  if (value === undefined) {
    const name = cryptic(token.utility);
    if (name) {
      const utility = token.utility.split('-', 1)[0];
      return { message: `${name} is not a public token name.`, example: catalog.example(utility, utilityKind(utility)) };
    }
    const found = catalog.find(token.utility);
    if (!found) return undefined;
    const { entries, utility } = found;
    if (entries.some((entry) => catalog.accepts(utility, entry))) return undefined;
    const entry = entries[0];
    const kind = COLOR_UTILITY.test(utility) && entryKind(entry) === 'color' ? 'color' : utilityKind(utility);
    const example = catalog.example(utility, kind, entry.value);
    const decorativeText = utility === 'text' && entry.decorativeOnly;
    if (!example && !decorativeText) return undefined;
    return {
      message: decorativeText ? `${entry.name} is for decoration only and has too little contrast for text.` :
        `${entry.name} is not a token for ${utility} utilities.`,
      example,
    };
  }

  const utility = utilityOf(token);
  const kind = valueKind(token, utility);
  for (const [, name] of value.matchAll(VARIABLE)) {
    if (!name || name.length > MAX_NAME) continue;
    if (cryptic(name)) return { message: `${name} is not a public token name.`, example: catalog.example(utility, kind) };
    if (!name.startsWith('--uifn-') || catalog.variables.has(name)) continue;
    const nearby = catalog.closestVariable(name);
    const example = catalog.example(utility, kind, nearby && entryKind(nearby) === kind ? nearby.value : undefined);
    return { message: `${name} is not a UIfn token.`, example };
  }

  const variable = onlyVariable(value);
  const entry = variable && variable.name.length <= MAX_NAME && catalog.byVariable.get(variable.name);
  if (!variable || !entry) return undefined;
  const expected = entryKind(entry);
  if (token.property === 'background' && expected === 'color') {
    return { message: `${variable.name} is used in the background shorthand.`, example: catalog.color('bg', entry.value) };
  }
  const allowed = catalog.accepts(utility, entry);
  if (!allowed && kind === undefined) return undefined;
  const example = allowed ? (kind !== undefined && kind === expected ? exampleOf(utility, entry) : undefined) :
    catalog.example(utility, kind, kind === expected ? entry.value : undefined);
  if (!allowed && !example) return undefined;
  return {
    message: allowed ? `${variable.name} has a utility of its own.` : `${variable.name} is not a token for ${utility} utilities.`,
    example,
    replacement: allowed && kind === expected && !variable.hasFallback ? catalog.exact(token, kind, example, entry) : undefined,
  };
};

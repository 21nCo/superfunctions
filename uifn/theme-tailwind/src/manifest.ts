import { getTheme, themeToVars, type FirstPartyThemeName } from '@uifn/theme';
import { cssVariableName, flattenTokens, PUBLIC_TOKEN_GROUPS, type DesignTokenTheme } from '@uifn/tokens';
import { semanticColorTokens, tailwindRecipeClasses, type ColorRole } from './contract';

export type { ColorRole } from './contract';

const COLOR_PREFIXES = ['bg-', 'border-', 'divide-', 'fill-', 'outline-', 'ring-', 'stroke-', 'text-'] as const;
export type ColorUtilityPrefix = (typeof COLOR_PREFIXES)[number];

const BORDER_PREFIXES = ['border-', 'divide-', 'outline-', 'ring-'] as const;
const COLOR_ROLE_PREFIXES = {
  accent: COLOR_PREFIXES,
  border: BORDER_PREFIXES,
  custom: COLOR_PREFIXES,
  danger: COLOR_PREFIXES,
  focus: ['outline-', 'ring-'],
  info: COLOR_PREFIXES,
  overlay: ['bg-'],
  success: COLOR_PREFIXES,
  surface: ['bg-'],
  text: ['text-'],
  warning: COLOR_PREFIXES,
} as const satisfies Record<ColorRole, readonly ColorUtilityPrefix[]>;

export interface UtilityManifestEntry<Prefix extends string = string> {
  /** Tailwind theme key. Combine a prefix with this name to form a class. */
  name: string;
  tokenPath: string;
  cssVariable: `--uifn-${string}`;
  value: string;
  prefixes: Prefix[];
}

export interface ColorUtilityManifestEntry extends UtilityManifestEntry<ColorUtilityPrefix> {
  decorativeOnly: boolean;
}

export interface UtilityManifest {
  manifestVersion: 1;
  themeName: string;
  utilities: {
    color: Record<ColorRole, ColorUtilityManifestEntry[]>;
    fontSize: UtilityManifestEntry[];
    lineHeight: UtilityManifestEntry[];
    fontWeight: UtilityManifestEntry[];
    fontFamily: UtilityManifestEntry[];
    radius: UtilityManifestEntry[];
    spacing: UtilityManifestEntry[];
    shadow: UtilityManifestEntry[];
  };
  recipeClasses: string[];
  colorRolePrefixes: Record<ColorRole, ColorUtilityPrefix[]>;
}

const SPACING_PREFIXES = [
  'gap-', 'gap-x-', 'gap-y-', 'h-', 'max-h-', 'max-w-', 'min-h-', 'min-w-', 'size-', 'space-x-', 'space-y-', 'w-',
  ...['m', 'p'].flatMap((kind) => ['', 'b', 'e', 'l', 'r', 's', 't', 'x', 'y'].map((side) => `${kind}${side}-`)),
].sort();

/** Describe the semantic utilities available for a theme using its resolved CSS values. */
export function createUtilityManifest(theme: FirstPartyThemeName | DesignTokenTheme = 'uifn-light'): UtilityManifest {
  const resolvedTheme = getTheme(theme);
  const vars = themeToVars(resolvedTheme);
  const decorativePaths = new Set(flattenTokens(resolvedTheme.tokens)
    .filter(({ token }) => token.$extensions?.uifn?.decorativeOnly)
    .map(({ path }) => path.join('.')));

  function entry<Prefix extends string>(
    name: string, path: string[], prefixes: readonly Prefix[],
  ): UtilityManifestEntry<Prefix> | undefined {
    const cssVariable = cssVariableName(path);
    const value = vars[cssVariable];
    if (value === undefined) return undefined;
    return { name, tokenPath: path.join('.'), cssVariable, value, prefixes: [...prefixes] };
  }

  function group(path: string[], names: readonly string[], prefixes: readonly string[]): UtilityManifestEntry[] {
    return [...names].sort().flatMap((name) => entry(`uifn-${name}`, [...path, name], prefixes) ?? []);
  }

  const roles = Object.keys(COLOR_ROLE_PREFIXES) as ColorRole[];
  const colorRolePrefixes = Object.fromEntries(
    roles.map((role) => [role, [...COLOR_ROLE_PREFIXES[role]]]),
  ) as UtilityManifest['colorRolePrefixes'];
  const color = Object.fromEntries(
    roles.map((role): [ColorRole, ColorUtilityManifestEntry[]] => [role, []]),
  ) as UtilityManifest['utilities']['color'];
  for (const { role, name, path } of semanticColorTokens) {
    const decorativeOnly = decorativePaths.has(path.join('.'));
    const prefixes = colorRolePrefixes[role].filter((prefix) => !decorativeOnly || prefix !== 'text-');
    const utility = entry(name, path, prefixes);
    if (utility) color[role].push({ ...utility, decorativeOnly });
  }
  for (const entries of Object.values(color)) {
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }

  const { typography, radius, space, elevation } = PUBLIC_TOKEN_GROUPS;
  return {
    manifestVersion: 1,
    themeName: resolvedTheme.name,
    utilities: {
      color,
      fontSize: group(['typography', 'size'], typography.size, ['text-']),
      lineHeight: group(['typography', 'lineHeight'], typography.lineHeight, ['leading-']),
      fontWeight: group(['typography', 'weight'], typography.weight, ['font-']),
      fontFamily: group(['typography', 'family'], typography.family, ['font-']),
      radius: group(['radius'], radius.value, ['rounded-']),
      spacing: group(['space'], space.value, SPACING_PREFIXES),
      shadow: group(['elevation', 'shadow'], elevation.shadow, ['shadow-']),
    },
    recipeClasses: tailwindRecipeClasses().sort(),
    colorRolePrefixes,
  };
}

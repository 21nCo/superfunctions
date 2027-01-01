import { getTheme, themeToVars, type FirstPartyThemeName } from '@uifn/theme';
import { cssVariableName, flattenTokens, PUBLIC_TOKEN_GROUPS, UIFnTokenError, type DesignToken, type DesignTokenTheme } from '@uifn/tokens';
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
  /** Theme key. Once registered in Tailwind, combine a prefix with this name to form a class. */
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
  /** Categories that createTailwindPreset() registers. Other categories describe token-backed candidates. */
  presetUtilityCategories: Array<keyof UtilityManifest['utilities']>;
  recipeClasses: string[];
  colorRolePrefixes: Record<ColorRole, ColorUtilityPrefix[]>;
}

export interface VersionedUtilityManifestEntry extends Readonly<Pick<UtilityManifestEntry, 'name' | 'tokenPath' | 'value'>> {
  /** The CSS theme variable, when the source declares one. */
  readonly cssVariable?: string;
  readonly prefixes: readonly string[];
  readonly decorativeOnly?: boolean;
  readonly lineHeight?: string;
  readonly letterSpacing?: string;
  readonly fontWeight?: string;
  readonly implicitLineHeight?: boolean;
  readonly inline?: boolean;
}

/** The read-only manifest shared by UIfn and app-authored Tailwind themes. */
export interface VersionedUtilityManifest {
  readonly manifestVersion: 1;
  readonly themeName: string;
  readonly utilities: Readonly<Record<Exclude<keyof UtilityManifest['utilities'], 'color'>, readonly VersionedUtilityManifestEntry[]>> & {
    readonly color: Readonly<Partial<Record<string, readonly VersionedUtilityManifestEntry[]>>>;
    readonly tracking?: readonly VersionedUtilityManifestEntry[];
  };
  readonly presetUtilityCategories: readonly (keyof VersionedUtilityManifest['utilities'])[];
  readonly recipeClasses: readonly string[];
  readonly colorRolePrefixes: Readonly<Partial<Record<string, readonly string[]>>>;
  readonly spacingUnit?: string;
  readonly spacingOverrides?: readonly string[];
  readonly colorScaleOverrides?: readonly string[];
  readonly colorOverrides?: readonly string[];
  readonly paletteResets?: readonly string[];
  readonly replacesFontSizes?: boolean;
  readonly tailwindVersion?: 3 | 4;
}

const SPACING_PREFIXES = [
  'gap-', 'gap-x-', 'gap-y-', 'h-', 'max-h-', 'max-w-', 'min-h-', 'min-w-', 'size-', 'space-x-', 'space-y-', 'w-',
  ...['m', 'p'].flatMap((kind) => ['', 'b', 'e', 'l', 'r', 's', 't', 'x', 'y'].map((side) => `${kind}${side}-`)),
].sort();

/** Describe the semantic utilities available for a theme using its resolved CSS values. */
export function createUtilityManifest(theme: FirstPartyThemeName | DesignTokenTheme = 'uifn-light'): UtilityManifest {
  const resolvedTheme = getTheme(theme);
  const tokens = new Map<string, DesignToken>();
  const aliasPaths = new Set<string>();
  const seenVariables = new Set<string>();
  const ambiguousVariables = new Set<string>();
  for (const { path, token } of flattenTokens(resolvedTheme.tokens)) {
    // Reference resolution uses dot-joined paths, which need to be unique even when CSS variables differ.
    const aliasPath = path.join('.');
    if (aliasPaths.has(aliasPath)) {
      throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Multiple token paths share the same reference name.', {
        tokenPath: aliasPath,
      });
    }
    aliasPaths.add(aliasPath);
    tokens.set(JSON.stringify(path), token);
    const variable = cssVariableName(path);
    if (seenVariables.has(variable)) ambiguousVariables.add(variable);
    seenVariables.add(variable);
  }
  const vars = themeToVars(resolvedTheme);

  function entry<Prefix extends string>(
    name: string, path: string[], prefixes: readonly Prefix[],
  ): UtilityManifestEntry<Prefix> | undefined {
    if (!tokens.has(JSON.stringify(path))) return undefined;
    const cssVariable = cssVariableName(path);
    if (ambiguousVariables.has(cssVariable)) {
      throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Multiple token paths map to the same CSS variable.', {
        cssVariable,
        tokenPath: path.join('.'),
      });
    }
    return { name, tokenPath: path.join('.'), cssVariable, value: vars[cssVariable], prefixes: [...prefixes] };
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
    const token = tokens.get(JSON.stringify(path));
    const roleTokens: readonly string[] = PUBLIC_TOKEN_GROUPS.color[role];
    // Match the contrast validator's default for tone steps.
    const toneStep = roleTokens.includes('emphasis') && (path[2] === 'emphasis' || path[2] === 'border');
    const decorativeOnly = token?.$extensions?.uifn?.decorativeOnly ?? toneStep;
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
    presetUtilityCategories: ['color'],
    recipeClasses: tailwindRecipeClasses().sort(),
    colorRolePrefixes,
  };
}

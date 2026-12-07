import {
  CONTRAST_MINIMUM,
  contrastRatio,
  formatOklch,
  parseColorToOklch,
  PUBLIC_TOKEN_GROUPS,
  UIFnTokenError,
  validateTokenTheme,
  type DesignTokenTheme,
  type OklchColor,
  type TokenTree,
} from '@uifn/tokens';
import { createFoundationalTokens } from './foundations';
import { assertSingleCssValue, colorToken, createBrandFoundationDefaults, DEFAULT_SCRIM } from './theme-values';

const ROLE_PATHS = {
  canvas: ['surface', 'canvas'],
  surface: ['surface', 'depth-1'],
  surfaceRaised: ['surface', 'raised'],
  surfaceMuted: ['surface', 'sunken'],
  border: ['border', 'default'],
  borderStrong: ['border', 'strong'],
  text: ['text', 'primary'],
  textMuted: ['text', 'muted'],
  textSubtle: ['text', 'subtle'],
  accent: ['accent', 'solid'],
  accentHover: ['accent', 'hover'],
  accentSoft: ['accent', 'subtle'],
  accentText: ['accent', 'text'],
  danger: ['danger', 'solid'],
  dangerSoft: ['danger', 'subtle'],
  warning: ['warning', 'solid'],
  warningSoft: ['warning', 'subtle'],
  success: ['success', 'solid'],
  successSoft: ['success', 'subtle'],
  info: ['info', 'solid'],
  infoSoft: ['info', 'subtle'],
  overlay: ['overlay', 'scrim'],
  focus: ['focus', 'ring'],
} as const;

const REQUIRED_ROLES = ['canvas', 'text', 'accent'] as const;
const TONES = ['accent', 'danger', 'warning', 'success', 'info'] as const;
type PaletteRole = keyof typeof ROLE_PATHS;
type ColorGroup = (typeof ROLE_PATHS)[PaletteRole][0];
type ColorGroups = Record<ColorGroup, Record<string, ReturnType<typeof colorToken>>>;
type Appearance = 'light' | 'dark';
type RadiusName = (typeof PUBLIC_TOKEN_GROUPS.radius.value)[number];
type FontFamilyName = (typeof PUBLIC_TOKEN_GROUPS.typography.family)[number];

export type ThemePalette = Record<(typeof REQUIRED_ROLES)[number], string> & Partial<Record<PaletteRole, string>>;

export interface PaletteFoundations {
  /** A single length replaces the medium radius, or provide named radius values. */
  radius?: string | Partial<Record<RadiusName, string>>;
  /** A single family list replaces the sans stack, or provide sans and mono stacks. */
  fontFamily?: string | Partial<Record<FontFamilyName, string>>;
}

export interface CreateThemeFromPaletteOptions {
  name: string;
  light: ThemePalette;
  dark: ThemePalette;
  foundations?: PaletteFoundations;
}

function readPalette(palette: ThemePalette, appearance: Appearance): ThemePalette {
  if (!palette || typeof palette !== 'object' || Array.isArray(palette)) {
    throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', 'Expected a palette object.', { path: appearance });
  }

  const values: Partial<Record<PaletteRole, string>> = {};
  for (const [role, value] of Object.entries(palette)) {
    if (!Object.hasOwn(ROLE_PATHS, role)) {
      throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Unknown palette role.', { path: `${appearance}.${role}` });
    }
    if (value === undefined) continue;
    const [group, name] = ROLE_PATHS[role as PaletteRole];
    const path = `color.${group}.${name}`;
    assertSingleCssValue(path, value);
    if (/^(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(value.trim())) {
      throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', 'Expected a leading # on the hex color.', { path });
    }
    values[role as PaletteRole] = value;
  }
  for (const role of REQUIRED_ROLES) {
    if (!Object.hasOwn(values, role)) {
      throw new UIFnTokenError('UIFN_TOKEN_REQUIRED_GROUP_MISSING', 'Missing required palette role.', { path: `${appearance}.${role}` });
    }
  }
  return values as ThemePalette;
}

function tint(background: OklchColor, ink: OklchColor, strength: number): string {
  return formatOklch({
    l: background.l + (ink.l - background.l) * strength,
    c: background.c * (1 - strength) + ink.c * strength,
    h: ink.c > 0.001 ? ink.h : background.h,
  });
}

function labelOn(background: string): ReturnType<typeof colorToken> {
  return colorToken(contrastRatio('#fff', background) >= contrastRatio('#000', background) ? '#fff' : '#000');
}

function paletteColorGroups(palette: ThemePalette, appearance: Appearance): ColorGroups {
  const values = readPalette(palette, appearance);
  const { canvas: canvasValue, text: textValue, accent: accentValue } = values;
  const canvas = parseColorToOklch(canvasValue);
  const ink = parseColorToOklch(textValue);
  const lift = appearance === 'light' ? parseColorToOklch('#fff') : ink;
  const depth = (strength: number) => colorToken(tint(canvas, lift, strength));
  const darken = (strength: number) => colorToken(tint(canvas, ink, strength));
  const muted = tint(canvas, ink, 0.77);
  const mutedText = contrastRatio(muted, canvasValue) > CONTRAST_MINIMUM ? muted : textValue;

  const colors: ColorGroups = {
    surface: {
      canvas: colorToken(canvasValue),
      raised: values.surface ? colorToken(values.surface) : depth(0.07),
      sunken: darken(0.03),
      overlay: depth(0.12),
      'depth-0': colorToken(canvasValue),
      'depth-1': depth(0.04),
      'depth-2': depth(0.07),
      'depth-3': depth(0.10),
      'depth-4': depth(0.13),
    },
    text: {
      primary: colorToken(textValue),
      secondary: colorToken(values.textMuted === undefined ? mutedText : textValue),
      muted: colorToken(mutedText, 'color.surface.canvas'),
      disabled: darken(0.44),
    },
    border: { subtle: darken(0.11), default: darken(0.22), strong: darken(0.39) },
    accent: { solid: colorToken(accentValue) },
    danger: { solid: colorToken('oklch(56% 0.19 25)') },
    warning: { solid: colorToken('oklch(66% 0.16 80)') },
    success: { solid: colorToken('oklch(54% 0.14 145)') },
    info: { solid: colorToken(accentValue) },
    overlay: { scrim: colorToken(DEFAULT_SCRIM) },
    focus: { ring: colorToken('initial') },
  };

  for (const [role, value] of Object.entries(values)) {
    const [group, name] = ROLE_PATHS[role as PaletteRole];
    colors[group][name] = colorToken(value, role === 'textMuted' ? 'color.surface.canvas' : undefined);
  }
  for (const tone of TONES) {
    const group = colors[tone];
    const solid = group.solid.$value;
    group.subtle ??= colorToken(tint(canvas, parseColorToOklch(solid), 0.16));
    group.contrast = labelOn(solid);
  }
  colors.accent.text ??= labelOn(colors.accent.subtle.$value);
  if (colors.accent.hover) colors.accent['hover-contrast'] = labelOn(colors.accent.hover.$value);
  return colors;
}

function foundationEntries(value: unknown, defaultRole: string, path: string): Array<[string, unknown]> {
  if (value === undefined) return [];
  if (typeof value === 'string') return [[defaultRole, value]];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', 'Expected a CSS value or a map of named values.', { path });
  }
  return Object.entries(value);
}

function foundationOverrides(foundations: PaletteFoundations): TokenTree {
  const base = createFoundationalTokens();
  const defaults = createBrandFoundationDefaults();
  const typography = base.typography as TokenTree;

  const radius: TokenTree = { ...defaults.radius };
  const family: TokenTree = { ...typography.family as TokenTree };
  for (const [name, value] of foundationEntries(foundations.radius, 'md', 'foundations.radius')) {
    const path = `radius.${name}`;
    if (!Object.hasOwn(radius, name)) throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Unknown radius name.', { path });
    if (value === undefined) continue;
    assertSingleCssValue(path, value);
    radius[name] = { $type: 'dimension', $value: value };
  }
  for (const [name, value] of foundationEntries(foundations.fontFamily, 'sans', 'foundations.fontFamily')) {
    const path = `typography.family.${name}`;
    if (!Object.hasOwn(family, name)) throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Unknown font family name.', { path });
    if (value === undefined) continue;
    assertSingleCssValue(path, value, true);
    family[name] = { $type: 'fontFamily', $value: value };
  }
  return { ...base, ...defaults, radius, typography: { ...typography, family } };
}

export function createThemeFromPalette({ name, light, dark, foundations = {} }: CreateThemeFromPaletteOptions): {
  light: DesignTokenTheme;
  dark: DesignTokenTheme;
} {
  if (typeof name !== 'string' || !name.trim()) {
    throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', 'Expected a theme name.', { path: 'name' });
  }

  function createAppearance(appearance: Appearance, palette: ThemePalette): DesignTokenTheme {
    try {
      const theme: DesignTokenTheme = {
        $schema: 'https://uifn.dev/schemas/tokens.schema.json',
        schemaVersion: 1,
        name: `${name}-${appearance}`,
        mode: appearance,
        tokens: { ...foundationOverrides(foundations), color: paletteColorGroups(palette, appearance) },
      };
      validateTokenTheme(theme, { exactContrast: true });
      return theme;
    } catch (error) {
      if (!(error instanceof UIFnTokenError) || error.code !== 'UIFN_CONTRAST_BUDGET') throw error;
      throw new UIFnTokenError('UIFN_TOKEN_CONTRAST_FAILED', 'Palette colors do not meet the contrast budget.', {
        ...error.details,
        appearance,
      });
    }
  }

  return { light: createAppearance('light', light), dark: createAppearance('dark', dark) };
}

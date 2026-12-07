import {
  CONTRAST_MINIMUM,
  formatOklch,
  measureContrastRatio,
  parseColorToOklch,
  PUBLIC_TOKEN_GROUPS,
  swiftColorContrastRatios,
  themeColorToSwiftValue,
  UIFnTokenError,
  validateTokenTheme,
  type DesignTokenTheme,
  type OklchColor,
  type TokenTree,
} from '@uifn/tokens';
import { createFoundationalTokens } from './foundations';
import { assertPaletteCssValue } from './palette-css';
import { colorToken, createBrandFoundationDefaults, DEFAULT_SCRIM } from './theme-values';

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
const DARKEST: OklchColor = { l: 0, c: 0, h: 0 };
const LIGHTEST: OklchColor = { l: 1, c: 0, h: 0 };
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
    assertPaletteCssValue('color', path, value);
    if (group !== 'overlay' && group !== 'focus') {
      try {
        parseColorToOklch(value);
      } catch (error) {
        if (!(error instanceof UIFnTokenError)) throw error;
        throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', 'Expected a supported opaque palette color.', { path });
      }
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
  const mappedBackground = themeColorToSwiftValue(background);
  const [light, dark] = ['#fff', '#000'].map((label) => {
    const web = measureContrastRatio(label, background);
    const swift = swiftColorContrastRatios(themeColorToSwiftValue(label), mappedBackground);
    return { label, web, minimum: Math.min(web, ...swift.map(([, ratio]) => ratio)) };
  });
  const best = light.minimum >= dark.minimum ? light : dark;
  // Some fills straddle the threshold across gamuts. Keep a readable web label
  // when no single black or white label meets the budget in every output gamut.
  if (best.minimum >= CONTRAST_MINIMUM) return colorToken(best.label);
  return colorToken(light.web >= dark.web ? light.label : dark.label);
}

function readsOn(text: string, surface: string): boolean {
  return measureContrastRatio(text, surface) >= CONTRAST_MINIMUM &&
    swiftColorContrastRatios(themeColorToSwiftValue(text), themeColorToSwiftValue(surface))
      .every(([, ratio]) => ratio >= CONTRAST_MINIMUM);
}

function paletteColorGroups(palette: ThemePalette, appearance: Appearance): ColorGroups {
  const values = readPalette(palette, appearance);
  const { canvas: canvasValue, text: textValue, accent: accentValue } = values;
  const canvas = parseColorToOklch(canvasValue);
  const ink = parseColorToOklch(textValue);
  const depthTarget = appearance === 'light' ? DARKEST : LIGHTEST;
  const towardInk = (strength: number) => colorToken(tint(canvas, ink, strength));
  const readableSurface = (target: OklchColor, strength: number) => {
    const value = tint(canvas, target, strength);
    return readsOn(textValue, value) ? value : canvasValue;
  };
  const muted = values.textMuted ?? tint(canvas, ink, 0.77);
  const mutedText = readsOn(muted, canvasValue) ? muted : textValue;
  const raisedValue = values.surfaceRaised ?? readableSurface(LIGHTEST, 0.07);
  const sunkenValue = values.surfaceMuted ?? readableSurface(DARKEST, 0.07);
  const overlayValue = readableSurface(LIGHTEST, 0.12);
  const depths = {
    'depth-1': values.surface ?? readableSurface(depthTarget, 0.04),
    'depth-2': readableSurface(depthTarget, 0.07),
    'depth-3': readableSurface(depthTarget, 0.10),
    'depth-4': readableSurface(depthTarget, 0.13),
  };
  const secondary = [raisedValue, sunkenValue, overlayValue, ...Object.values(depths)]
    .every((surface) => readsOn(mutedText, surface)) ? mutedText : textValue;

  const colors: ColorGroups = {
    surface: {
      canvas: colorToken(canvasValue),
      raised: colorToken(raisedValue),
      sunken: colorToken(sunkenValue),
      overlay: colorToken(overlayValue),
      'depth-0': colorToken(canvasValue),
      ...Object.fromEntries(Object.entries(depths).map(([role, value]) => [role, colorToken(value)])),
    },
    text: {
      primary: colorToken(textValue, 'color.surface.raised'),
      secondary: colorToken(secondary, 'color.surface.raised'),
      muted: colorToken(mutedText, 'color.surface.canvas'),
      disabled: towardInk(0.44),
    },
    border: { subtle: towardInk(0.11), default: towardInk(0.22), strong: towardInk(0.39) },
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
    colors[group][name] = colorToken(value, colors[group][name]?.$extensions?.uifn?.contrastAgainst);
  }
  for (const role of ['primary', 'secondary'] as const) {
    const token = colors.text[role];
    token.$extensions = { uifn: {
      ...token.$extensions?.uifn,
      additionalContrastAgainst: [
        'color.surface.sunken',
        'color.surface.overlay',
        ...Object.keys(depths).map((role) => `color.surface.${role}`),
      ],
    } };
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
  if (!foundations || typeof foundations !== 'object' || Array.isArray(foundations)) {
    throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', 'Expected a foundations object.', { path: 'foundations' });
  }
  for (const name of Object.keys(foundations)) {
    if (name !== 'radius' && name !== 'fontFamily') {
      throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Unknown foundation option.', { path: 'foundations.' + name });
    }
  }
  const base = createFoundationalTokens();
  const defaults = createBrandFoundationDefaults();
  const typography = base.typography as TokenTree;

  const radius: TokenTree = { ...defaults.radius };
  const family: TokenTree = { ...typography.family as TokenTree };
  for (const [name, value] of foundationEntries(foundations.radius, 'md', 'foundations.radius')) {
    const path = `radius.${name}`;
    if (!Object.hasOwn(radius, name)) throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Unknown radius name.', { path });
    if (value === undefined) continue;
    assertPaletteCssValue('border-radius', path, value);
    radius[name] = { $type: 'dimension', $value: value };
  }
  for (const [name, value] of foundationEntries(foundations.fontFamily, 'sans', 'foundations.fontFamily')) {
    const path = `typography.family.${name}`;
    if (!Object.hasOwn(family, name)) throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Unknown font family name.', { path });
    if (value === undefined) continue;
    assertPaletteCssValue('font-family', path, value);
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
      const color = paletteColorGroups(palette, appearance);
      const theme: DesignTokenTheme = {
        $schema: 'https://uifn.dev/schemas/tokens.schema.json',
        schemaVersion: 1,
        name: `${name}-${appearance}`,
        mode: appearance,
        tokens: { ...foundationOverrides(foundations), color },
      };
      validateTokenTheme(theme, { exactContrast: true });
      return theme;
    } catch (error) {
      if (!(error instanceof UIFnTokenError)) throw error;
      const budgetFailure = error.code === 'UIFN_CONTRAST_BUDGET';
      throw new UIFnTokenError(budgetFailure ? 'UIFN_TOKEN_CONTRAST_FAILED' : error.code,
        budgetFailure ? 'Palette colors do not meet the contrast budget.' : error.message, {
        ...error.details,
        appearance,
      });
    }
  }

  return { light: createAppearance('light', light), dark: createAppearance('dark', dark) };
}

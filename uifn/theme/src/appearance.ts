import type { DesignTokenTheme } from '@uifn/tokens';
import { themeToVars } from './mount';
import { createPreferenceMedia } from './preference-media';
import type { ThemeDensity, ThemeDirection, ThemePreference, ThemePreferenceEnvironment } from './preferences';
import { FIRST_PARTY_THEMES } from './provider';

export interface AppearanceScheme {
  mode: ThemePreference;
  light: string;
  dark: string;
}

export const APPEARANCE_SIZES = Object.freeze([0.875, 0.9375, 1, 1.0625, 1.125, 1.25] as const);
export type AppearanceSize = (typeof APPEARANCE_SIZES)[number];
export type AppearanceContrast = 'standard' | 'more';

export interface AppearanceValue {
  readonly scheme: Readonly<AppearanceScheme>;
  readonly shape: string;
  readonly typeface?: string;
  readonly size: AppearanceSize;
  readonly density: ThemeDensity;
  readonly direction: ThemeDirection;
  readonly contrast: AppearanceContrast;
}

export interface AppearanceShape {
  '--uifn-shape-control-radius': string;
  '--uifn-shape-panel-radius': string;
  '--uifn-shape-tab-radius': string;
  '--uifn-shape-shell-gap': string;
}

export interface AppearanceTypeface {
  id: string;
  label: string;
  family: string;
  mono?: string;
}

export interface AppearanceTheme {
  theme: DesignTokenTheme;
  highContrast?: DesignTokenTheme;
}

export interface CreateAppearanceOptions {
  scheme?: Partial<AppearanceScheme>;
  shape?: string;
  typeface?: string;
  size?: AppearanceSize;
  density?: ThemeDensity;
  direction?: ThemeDirection;
  contrast?: AppearanceContrast;
  themes?: Readonly<Record<string, AppearanceTheme>>;
  shapes?: Readonly<Record<string, AppearanceShape>>;
  typefaces?: readonly AppearanceTypeface[];
  defaults?: { scheme?: Partial<Omit<AppearanceScheme, 'mode'>>; shape?: string; typeface?: string };
  environment?: ThemePreferenceEnvironment;
}

export interface AppearanceFallback {
  readonly axis: 'scheme.light' | 'scheme.dark' | 'shape' | 'typeface';
  readonly requested: string;
  readonly resolved: string | null;
}

export interface ResolvedAppearance extends AppearanceValue {
  readonly resolvedMode: 'light' | 'dark';
  readonly themeId: string;
  readonly theme: DesignTokenTheme;
  readonly vars: Readonly<Record<`--uifn-${string}`, string>>;
  readonly forcedColors: boolean;
  readonly reducedMotion: boolean;
  readonly fallbacks: readonly AppearanceFallback[];
}

export interface AppearanceController {
  readonly value: AppearanceValue;
  getSnapshot(): ResolvedAppearance;
  subscribe(listener: (snapshot: ResolvedAppearance) => void): () => void;
  destroy(): void;
}

const FIRST_PARTY_SCHEME = { light: 'uifn-light', dark: 'uifn-dark' };
const FIRST_PARTY_APPEARANCE_THEMES: Record<string, AppearanceTheme> = {
  'uifn-light': { theme: FIRST_PARTY_THEMES['uifn-light'], highContrast: FIRST_PARTY_THEMES['uifn-high-contrast-light'] },
  'uifn-dark': { theme: FIRST_PARTY_THEMES['uifn-dark'], highContrast: FIRST_PARTY_THEMES['uifn-high-contrast-dark'] },
  'uifn-high-contrast-light': { theme: FIRST_PARTY_THEMES['uifn-high-contrast-light'] },
  'uifn-high-contrast-dark': { theme: FIRST_PARTY_THEMES['uifn-high-contrast-dark'] },
};

const SHAPES: Record<string, AppearanceShape> = {
  square: {
    '--uifn-shape-control-radius': '0',
    '--uifn-shape-panel-radius': '0',
    '--uifn-shape-tab-radius': '0',
    '--uifn-shape-shell-gap': 'var(--uifn-space-2)',
  },
  soft: {
    '--uifn-shape-control-radius': 'var(--uifn-radius-md)',
    '--uifn-shape-panel-radius': 'var(--uifn-radius-lg)',
    '--uifn-shape-tab-radius': 'var(--uifn-radius-sm)',
    '--uifn-shape-shell-gap': 'var(--uifn-space-3)',
  },
  round: {
    '--uifn-shape-control-radius': 'var(--uifn-radius-full)',
    '--uifn-shape-panel-radius': 'var(--uifn-radius-xl)',
    '--uifn-shape-tab-radius': 'var(--uifn-radius-full)',
    '--uifn-shape-shell-gap': 'var(--uifn-space-4)',
  },
};

function defaultId<T>(registry: Map<string, T>, fallback: string | undefined, builtin?: string) {
  return fallback !== undefined && registry.has(fallback) ? fallback : builtin;
}

export function createAppearance(options: CreateAppearanceOptions = {}): AppearanceController {
  const themes = new Map(Object.entries({ ...FIRST_PARTY_APPEARANCE_THEMES, ...options.themes }));
  const shapes = new Map(Object.entries({ ...SHAPES, ...options.shapes }));
  const typefaces = new Map(options.typefaces?.map((typeface) => [typeface.id, typeface]));
  const defaults = {
    light: defaultId(themes, options.defaults?.scheme?.light, FIRST_PARTY_SCHEME.light)!,
    dark: defaultId(themes, options.defaults?.scheme?.dark, FIRST_PARTY_SCHEME.dark)!,
    shape: defaultId(shapes, options.defaults?.shape, 'soft')!,
    typeface: defaultId(typefaces, options.defaults?.typeface),
  };
  const value: AppearanceValue = Object.freeze({
    scheme: Object.freeze({
      mode: options.scheme?.mode ?? 'system',
      light: options.scheme?.light ?? options.defaults?.scheme?.light ?? defaults.light,
      dark: options.scheme?.dark ?? options.defaults?.scheme?.dark ?? defaults.dark,
    }),
    shape: options.shape ?? options.defaults?.shape ?? defaults.shape,
    typeface: options.typeface ?? options.defaults?.typeface,
    size: APPEARANCE_SIZES.find((size) => size === options.size) ?? 1,
    density: options.density ?? 'comfortable',
    direction: options.direction ?? 'ltr',
    contrast: options.contrast ?? 'standard',
  });
  const fallbacks: AppearanceFallback[] = [];
  function resolveId<T>(registry: Map<string, T>, axis: AppearanceFallback['axis'], requested: string, fallback: string | undefined) {
    if (registry.has(requested)) return requested;
    fallbacks.push(Object.freeze({ axis, requested, resolved: fallback ?? null }));
    return fallback;
  }
  const scheme = Object.freeze({
    mode: value.scheme.mode,
    light: resolveId(themes, 'scheme.light', value.scheme.light, defaults.light)!,
    dark: resolveId(themes, 'scheme.dark', value.scheme.dark, defaults.dark)!,
  });
  const shape = resolveId(shapes, 'shape', value.shape, defaults.shape)!;
  const typeface = value.typeface === undefined ? undefined : resolveId(typefaces, 'typeface', value.typeface, defaults.typeface);
  const face = typeface === undefined ? undefined : typefaces.get(typeface);
  const media = createPreferenceMedia(options.environment);
  const listeners = new Set<(snapshot: ResolvedAppearance) => void>();
  let destroyed = false;
  function getSnapshot(): ResolvedAppearance {
    const { resolvedMode, forcedColors, reducedMotion } = media.getSnapshot(scheme.mode);
    const themeId = scheme[resolvedMode];
    const pair = themes.get(themeId)!;
    const useHighContrast = forcedColors || value.contrast === 'more';
    const theme = useHighContrast ? (pair.highContrast ?? pair.theme) : pair.theme;
    const vars = themeToVars(theme);
    if (face) {
      vars['--uifn-typography-family-sans'] = face.family;
      if (face.mono !== undefined) vars['--uifn-typography-family-mono'] = face.mono;
    }
    const shapeVars = shapes.get(shape)!;
    vars['--uifn-shape-control-radius'] = shapeVars['--uifn-shape-control-radius'];
    vars['--uifn-shape-panel-radius'] = shapeVars['--uifn-shape-panel-radius'];
    vars['--uifn-shape-tab-radius'] = shapeVars['--uifn-shape-tab-radius'];
    vars['--uifn-shape-shell-gap'] = shapeVars['--uifn-shape-shell-gap'];
    vars['--uifn-size-scale'] = String(value.size);
    return Object.freeze({
      ...value, scheme, shape, typeface, resolvedMode, themeId, theme, forcedColors, reducedMotion,
      vars: Object.freeze(vars),
      fallbacks: Object.freeze([...fallbacks]),
    });
  }
  const stop = media.subscribe(() => {
    if (destroyed || listeners.size === 0) return;
    const snapshot = getSnapshot();
    for (const listener of listeners) listener(snapshot);
  });
  return {
    value,
    getSnapshot,
    subscribe(listener) {
      if (destroyed) throw new Error('UIFN_APPEARANCE_DESTROYED');
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stop();
      listeners.clear();
    },
  };
}

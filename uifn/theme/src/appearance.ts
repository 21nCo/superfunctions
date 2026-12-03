import { resolveTokenReferences, type DesignTokenTheme } from '@uifn/tokens';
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
  readonly axis: 'scheme.mode' | 'scheme.light' | 'scheme.dark' | 'shape' | 'typeface' | 'size' | 'density' | 'direction' | 'contrast';
  readonly requested: string;
  readonly resolved: string | null;
}

type ReadonlyTheme<T> = { readonly [Key in keyof T]: ReadonlyTheme<T[Key]> };

export interface ResolvedAppearance extends AppearanceValue {
  readonly resolvedMode: 'light' | 'dark';
  readonly themeId: string;
  readonly theme: ReadonlyTheme<DesignTokenTheme>;
  /** The contrast of the selected palette. The requested preference is on AppearanceController.value. */
  readonly contrast: AppearanceContrast;
  readonly vars: Readonly<Record<`--uifn-${string}`, string>>;
  readonly forcedColors: boolean;
  readonly reducedMotion: boolean;
  readonly fallbacks: readonly AppearanceFallback[];
}

export interface AppearanceController {
  /** Configured choices, including any missing IDs. Read the effective choices with getSnapshot(). */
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
    '--uifn-shape-shell-gap': 'var(--uifn-space-2, .5rem)',
  },
  soft: {
    '--uifn-shape-control-radius': 'var(--uifn-radius-md)',
    '--uifn-shape-panel-radius': 'var(--uifn-radius-lg)',
    '--uifn-shape-tab-radius': 'var(--uifn-radius-sm)',
    '--uifn-shape-shell-gap': 'var(--uifn-space-3, .75rem)',
  },
  round: {
    '--uifn-shape-control-radius': 'var(--uifn-radius-full)',
    '--uifn-shape-panel-radius': 'var(--uifn-radius-xl)',
    '--uifn-shape-tab-radius': 'var(--uifn-radius-full)',
    '--uifn-shape-shell-gap': 'var(--uifn-space-4, 1rem)',
  },
};

function defaultId<T>(registry: Map<string, T>, fallback: string | undefined, builtin?: string) {
  return fallback !== undefined && registry.has(fallback) ? fallback : builtin;
}

function choiceLabel(value: unknown): string {
  return value !== null && typeof value === 'object' ? Object.prototype.toString.call(value) : String(value);
}

function configuredId(input: string | undefined, fallback: string | undefined) {
  return input === undefined ? fallback : input;
}

function freezeThemeTree(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  Object.values(value).forEach(freezeThemeTree);
}

function prepareTheme(input: DesignTokenTheme) {
  const { theme } = resolveTokenReferences(structuredClone(input));
  freezeThemeTree(theme);
  return { theme, vars: themeToVars(theme) };
}

export function createAppearance(options: CreateAppearanceOptions = {}): AppearanceController {
  const themes = new Map(Object.entries({ ...FIRST_PARTY_APPEARANCE_THEMES, ...options.themes }));
  const shapes = new Map(Object.entries({ ...SHAPES, ...options.shapes }));
  const typefaces = new Map(options.typefaces?.map((typeface) => [typeface.id, typeface]));
  const fallbacks: AppearanceFallback[] = [];
  function choice<T extends string | number>(axis: AppearanceFallback['axis'], requested: T | undefined, allowed: readonly T[], fallback: T) {
    if (requested === undefined) return fallback;
    if (allowed.includes(requested)) return requested;
    fallbacks.push(Object.freeze({ axis, requested: choiceLabel(requested), resolved: String(fallback) }));
    return fallback;
  }
  const defaults = {
    light: defaultId(themes, options.defaults?.scheme?.light, FIRST_PARTY_SCHEME.light)!,
    dark: defaultId(themes, options.defaults?.scheme?.dark, FIRST_PARTY_SCHEME.dark)!,
    shape: defaultId(shapes, options.defaults?.shape, 'soft')!,
    typeface: defaultId(typefaces, options.defaults?.typeface),
  };
  const requested = {
    light: configuredId(options.scheme?.light, defaults.light),
    dark: configuredId(options.scheme?.dark, defaults.dark),
    shape: configuredId(options.shape, defaults.shape),
    typeface: configuredId(options.typeface, defaults.typeface),
  };
  const value: AppearanceValue = Object.freeze({
    scheme: Object.freeze({
      mode: choice('scheme.mode', options.scheme?.mode, ['light', 'dark', 'system'], 'system'),
      light: choiceLabel(requested.light),
      dark: choiceLabel(requested.dark),
    }),
    shape: choiceLabel(requested.shape),
    typeface: requested.typeface === undefined ? undefined : choiceLabel(requested.typeface),
    size: choice('size', options.size, APPEARANCE_SIZES, 1),
    density: choice('density', options.density, ['compact', 'comfortable', 'spacious'], 'comfortable'),
    direction: choice('direction', options.direction, ['ltr', 'rtl'], 'ltr'),
    contrast: choice('contrast', options.contrast, ['standard', 'more'], 'standard'),
  });
  function resolveId<T>(registry: Map<string, T>, axis: AppearanceFallback['axis'], input: unknown, fallback: string | undefined) {
    if (typeof input === 'string' && registry.has(input)) return input;
    fallbacks.push(Object.freeze({ axis, requested: choiceLabel(input), resolved: fallback ?? null }));
    return fallback;
  }
  const scheme = Object.freeze({
    mode: value.scheme.mode,
    light: resolveId(themes, 'scheme.light', requested.light, defaults.light)!,
    dark: resolveId(themes, 'scheme.dark', requested.dark, defaults.dark)!,
  });
  const shape = resolveId(shapes, 'shape', requested.shape, defaults.shape)!;
  const typeface = requested.typeface === undefined
    ? undefined
    : resolveId(typefaces, 'typeface', requested.typeface, defaults.typeface);
  const face = typeface === undefined ? undefined : typefaces.get(typeface);
  const shapeVars = shapes.get(shape)!;
  const overrides = {
    ...(face ? { '--uifn-typography-family-sans': face.family } : {}),
    ...(face?.mono !== undefined ? { '--uifn-typography-family-mono': face.mono } : {}),
    '--uifn-shape-control-radius': shapeVars['--uifn-shape-control-radius'],
    '--uifn-shape-panel-radius': shapeVars['--uifn-shape-panel-radius'],
    '--uifn-shape-tab-radius': shapeVars['--uifn-shape-tab-radius'],
    '--uifn-shape-shell-gap': shapeVars['--uifn-shape-shell-gap'],
    '--uifn-size-scale': String(value.size),
  };
  const reachableIds = new Set(scheme.mode === 'system' ? [scheme.light, scheme.dark] : [scheme[scheme.mode]]);
  const preparedThemes = new Map([...reachableIds].map((id) => {
    const { theme, highContrast } = themes.get(id)!;
    return [id, { standard: prepareTheme(theme), more: highContrast ? prepareTheme(highContrast) : undefined }] as const;
  }));
  const media = createPreferenceMedia(options.environment);
  const listeners = new Set<(snapshot: ResolvedAppearance) => void>();
  const reportedFallbacks = Object.freeze(fallbacks);
  let destroyed = false;
  function resolve({ resolvedMode, forcedColors, reducedMotion }: ReturnType<typeof media.getSnapshot>): ResolvedAppearance {
    const themeId = scheme[resolvedMode];
    const pair = preparedThemes.get(themeId)!;
    const requestedMore = value.contrast === 'more';
    const paired = forcedColors || requestedMore ? pair.more : undefined;
    const { theme, vars } = paired ?? pair.standard;
    const contrast = paired || theme.mode === 'high-contrast-light' || theme.mode === 'high-contrast-dark' ? 'more' : 'standard';
    const contrastFallback: AppearanceFallback = { axis: 'contrast', requested: 'more', resolved: 'standard' };
    return Object.freeze({
      ...value, scheme, shape, typeface, contrast, resolvedMode, themeId, theme, forcedColors, reducedMotion,
      vars: Object.freeze({ ...vars, ...overrides }),
      fallbacks: requestedMore && contrast === 'standard'
        ? Object.freeze([...reportedFallbacks, Object.freeze(contrastFallback)])
        : reportedFallbacks,
    });
  }
  let currentMedia = media.getSnapshot(scheme.mode);
  let snapshot = resolve(currentMedia);
  let lastQueuedSnapshot = snapshot;
  const pending: Array<{ snapshot: ResolvedAppearance; subscribers: Array<(snapshot: ResolvedAppearance) => void> }> = [];
  let publishing = false;
  function getSnapshot() {
    if (destroyed) return snapshot;
    const next = media.getSnapshot(scheme.mode);
    if (next.resolvedMode !== currentMedia.resolvedMode || next.forcedColors !== currentMedia.forcedColors ||
        next.reducedMotion !== currentMedia.reducedMotion) {
      snapshot = resolve(next);
      currentMedia = next;
    }
    return snapshot;
  }
  const stop = media.subscribe(() => {
    if (destroyed) return;
    const current = getSnapshot();
    if (current === lastQueuedSnapshot) return;
    lastQueuedSnapshot = current;
    pending.push({ snapshot: current, subscribers: [...listeners] });
    if (publishing) return;
    const errors: unknown[] = [];
    publishing = true;
    try {
      while (pending.length > 0) {
        const next = pending.shift()!;
        for (const listener of next.subscribers) {
          if (!listeners.has(listener)) continue;
          try {
            listener(next.snapshot);
          } catch (error) {
            errors.push(error);
          }
        }
      }
    } finally {
      publishing = false;
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'UIfn appearance subscribers failed');
  });
  return {
    value,
    getSnapshot,
    subscribe(listener) {
      if (destroyed) throw new Error('UIFN_APPEARANCE_DESTROYED');
      const subscription = (next: ResolvedAppearance) => listener(next);
      listeners.add(subscription);
      return () => { listeners.delete(subscription); };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      pending.length = 0;
      listeners.clear();
      stop();
    },
  };
}

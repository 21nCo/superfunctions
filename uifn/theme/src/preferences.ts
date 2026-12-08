import { createPreferenceMedia } from './preference-media';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ThemeDensity = 'compact' | 'comfortable' | 'spacious';
export type ThemeDirection = 'ltr' | 'rtl';

export interface PreferenceMediaQueryList {
  readonly matches: boolean;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
  addListener?: (listener: () => void) => void;
  removeListener?: (listener: () => void) => void;
}

export interface ThemePreferenceEnvironment {
  matchMedia?: (query: string) => PreferenceMediaQueryList;
}

export interface ThemePreferenceSnapshot {
  readonly preference: ThemePreference;
  readonly resolvedMode: 'light' | 'dark';
  readonly density: ThemeDensity;
  readonly direction: ThemeDirection;
  readonly forcedColors: boolean;
  readonly reducedMotion: boolean;
}

export interface CreateThemePreferenceOptions {
  preference?: ThemePreference;
  density?: ThemeDensity;
  direction?: ThemeDirection;
  environment?: ThemePreferenceEnvironment;
}

export interface ThemePreferenceController {
  getSnapshot(): ThemePreferenceSnapshot;
  setPreference(preference: ThemePreference): void;
  setDensity(density: ThemeDensity): void;
  setDirection(direction: ThemeDirection): void;
  subscribe(listener: (snapshot: ThemePreferenceSnapshot) => void): () => void;
  destroy(): void;
}

export function createThemePreferenceController(options: CreateThemePreferenceOptions = {}): ThemePreferenceController {
  const media = createPreferenceMedia(options.environment, 'modern-first');
  let preference = options.preference ?? 'system';
  let density = options.density ?? 'comfortable';
  let direction = options.direction ?? 'ltr';
  let destroyed = false;
  const listeners = new Set<(snapshot: ThemePreferenceSnapshot) => void>();

  const snapshot = (): ThemePreferenceSnapshot => {
    const { resolvedMode, forcedColors, reducedMotion } = media.getSnapshot(preference);
    return Object.freeze({ preference, resolvedMode, density, direction, forcedColors, reducedMotion });
  };
  const notify = () => {
    if (!destroyed) listeners.forEach((listener) => listener(snapshot()));
  };
  const stop = media.subscribe(notify);

  const assertAlive = () => {
    if (destroyed) throw new Error('UIFN_THEME_PREFERENCE_DESTROYED');
  };

  return {
    getSnapshot: snapshot,
    setPreference(next) { assertAlive(); preference = next; notify(); },
    setDensity(next) { assertAlive(); density = next; notify(); },
    setDirection(next) { assertAlive(); direction = next; notify(); },
    subscribe(listener) { assertAlive(); listeners.add(listener); return () => listeners.delete(listener); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      listeners.clear();
      stop();
    },
  };
}

export function preferenceAttributes(
  snapshot: ThemePreferenceSnapshot,
  resolveThemeName?: (mode: ThemePreferenceSnapshot['resolvedMode']) => string,
): Record<string, string> {
  return {
    'data-uifn-theme': resolveThemeName?.(snapshot.resolvedMode) ?? `uifn-${snapshot.resolvedMode}`,
    'data-uifn-density': snapshot.density,
    'data-uifn-reduced-motion': String(snapshot.reducedMotion),
    'data-uifn-forced-colors': String(snapshot.forcedColors),
    dir: snapshot.direction,
  };
}

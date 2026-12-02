import type { PreferenceMediaQueryList, ThemePreference, ThemePreferenceEnvironment } from './preferences';

export function createPreferenceMedia(environment: ThemePreferenceEnvironment = {}) {
  const dark = environment.matchMedia?.('(prefers-color-scheme: dark)');
  const reduced = environment.matchMedia?.('(prefers-reduced-motion: reduce)');
  const forced = environment.matchMedia?.('(forced-colors: active)');
  const queries = new Set([dark, reduced, forced].filter(
    (query): query is PreferenceMediaQueryList => Boolean(query)
  ));

  return {
    getSnapshot(preference: ThemePreference) {
      const resolvedMode = preference === 'system' ? (dark?.matches ? 'dark' : 'light') : preference;
      return {
        resolvedMode,
        forcedColors: forced?.matches ?? false,
        reducedMotion: reduced?.matches ?? false,
      } as const;
    },
    subscribe(listener: () => void) {
      for (const query of queries) {
        if (query.addEventListener) query.addEventListener('change', listener);
        else query.addListener?.(listener);
      }
      return () => {
        for (const query of queries) {
          if (query.removeEventListener) query.removeEventListener('change', listener);
          else query.removeListener?.(listener);
        }
      };
    },
  };
}

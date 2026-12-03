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
      let notify: (() => void) | undefined = listener;
      const dispatch = () => notify?.();
      const remove: Array<() => void> = [];
      for (const query of queries) {
        if (query.addEventListener && query.removeEventListener) {
          const removeEventListener = query.removeEventListener;
          query.addEventListener('change', dispatch);
          remove.push(() => removeEventListener.call(query, 'change', dispatch));
        } else if (query.addListener && query.removeListener) {
          const removeListener = query.removeListener;
          query.addListener(dispatch);
          remove.push(() => removeListener.call(query, dispatch));
        } else if (query.addEventListener) {
          query.addEventListener('change', dispatch);
        } else {
          query.addListener?.(dispatch);
        }
      }
      return () => {
        notify = undefined;
        remove.forEach((unsubscribe) => unsubscribe());
      };
    },
  };
}

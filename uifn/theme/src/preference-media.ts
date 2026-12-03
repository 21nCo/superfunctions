import type { PreferenceMediaQueryList, ThemePreference, ThemePreferenceEnvironment } from './preferences';

export function createPreferenceMedia(
  environment?: ThemePreferenceEnvironment,
  registration: 'complete-pair' | 'modern-first' = 'complete-pair',
) {
  const dark = environment?.matchMedia?.('(prefers-color-scheme: dark)');
  const reduced = environment?.matchMedia?.('(prefers-reduced-motion: reduce)');
  const forced = environment?.matchMedia?.('(forced-colors: active)');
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
      function detach(): unknown[] {
        notify = undefined;
        const errors: unknown[] = [];
        for (const unsubscribe of remove.splice(0)) {
          try {
            unsubscribe();
          } catch (error) {
            errors.push(error);
          }
        }
        return errors;
      }
      try {
        for (const query of queries) {
          const { addEventListener, removeEventListener, addListener, removeListener } = query;
          const modern = addEventListener && (registration === 'modern-first' || removeEventListener || !(addListener && removeListener));
          if (!modern && !addListener) continue;

          if (removeEventListener && (modern || !removeListener)) {
            remove.push(() => removeEventListener.call(query, 'change', dispatch));
          } else if (removeListener) {
            remove.push(() => removeListener.call(query, dispatch));
          }
          if (modern) addEventListener.call(query, 'change', dispatch);
          else addListener?.call(query, dispatch);
        }
      } catch (error) {
        const cleanupErrors = detach();
        if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'UIfn media registration failed');
        throw error;
      }
      return () => {
        const errors = detach();
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'UIfn media teardown failed');
      };
    },
  };
}

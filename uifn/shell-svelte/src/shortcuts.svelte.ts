import { getContext, onDestroy, setContext } from 'svelte';
import { createShortcuts, type ShortcutOptions, type ShortcutRegistry } from '@uifn/shell';

export interface UseShortcutsOptions extends ShortcutOptions {
  /** Where the registry listens for `keydown`. Defaults to `window` in the browser. */
  readonly target?: EventTarget;
}

const key = Symbol('uifn-shell-shortcuts');

/**
 * Creates the app's shortcut registry for the component that calls it (usually the app root), shares it with
 * `ShortcutHint` and `CommandPalette` below it, and destroys it when that component unmounts.
 * Call it during component initialisation.
 */
export function useShortcuts(options: UseShortcutsOptions = {}): ShortcutRegistry {
  const { target, ...shortcutOptions } = options;
  // On the server there is no window; the registry then listens to a target nothing dispatches to.
  const registry = createShortcuts(target ?? (typeof window === 'undefined' ? new EventTarget() : window), shortcutOptions);
  setContext(key, registry);
  onDestroy(() => registry.destroy());
  return registry;
}

/** The registry `useShortcuts` shares with this component, or undefined outside one. */
export function getShortcuts(): ShortcutRegistry | undefined {
  return getContext<ShortcutRegistry | undefined>(key);
}

/**
 * Reads a shortcut's label from a registry and follows registrations. Labels are read in the browser only:
 * `Mod` becomes ⌘ on Apple platforms and Ctrl elsewhere, which the server cannot know.
 */
export function shortcutLabels(read: () => ShortcutRegistry | undefined): { describe(id: string): string | undefined } {
  // Each notification stores a new holder, so every label read through it runs again.
  let current = $state.raw<{ readonly registry: ShortcutRegistry | undefined }>({ registry: undefined });
  $effect(() => {
    const registry = read();
    current = { registry: undefined };
    if (!registry) return;
    // The registry calls back inside other effects (a registration); assigning without reading keeps them
    // from depending on the holder.
    return registry.subscribe(() => { current = { registry }; });
  });
  return {
    describe: (id) => current.registry?.describeShortcut(id),
  };
}

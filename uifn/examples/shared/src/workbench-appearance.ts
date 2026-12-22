import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  createLocalStorageProfileStorage,
  createMemoryProfileStorage,
  createProfileStore,
  definePolicy,
  parseAppearance,
  resolveAppearance,
  type AppearanceProfileRegistry,
  type AppearanceProfileStorage,
  type AppearanceValue,
  type SavedAppearance,
} from '@uifn/theme';

const WORKBENCH_PROFILE_NAME = 'Workbench';

/** The themes, shapes and typefaces the workbench settings page offers. */
export const WORKBENCH_APPEARANCE_REGISTRY: AppearanceProfileRegistry = {
  typefaces: [
    { id: 'system', label: 'System', family: 'system-ui, sans-serif' },
    { id: 'serif', label: 'Serif', family: 'ui-serif, Georgia, serif' },
    { id: 'mono', label: 'Monospace', family: 'ui-monospace, monospace' },
  ],
  defaults: { typeface: 'system' },
};

export interface WorkbenchAppearanceQuery {
  readonly theme?: string;
  readonly shape?: string;
}

export interface WorkbenchAppearanceStore {
  /** The saved choices, the defaults when the stored value is corrupted, or undefined when nothing has been saved. */
  load(): AppearanceValue | undefined;
  /** Saves the choices as the active profile. Returns false when they could not be stored. */
  save(appearance: SavedAppearance): boolean;
}

/** The page's initial choices: a saved appearance wins, and the query applies only while nothing has been saved. */
export function seedAppearance(saved: SavedAppearance | undefined, query: WorkbenchAppearanceQuery): SavedAppearance {
  if (saved) return saved;
  const { theme, shape } = query;
  return {
    ...(theme ? {
      scheme: {
        mode: theme.endsWith('dark') ? 'dark' : 'light',
        ...(theme.startsWith('high-contrast') ? { light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' } : {}),
      },
    } : {}),
    ...(shape ? { shape } : {}),
  };
}

/** Keeps the workbench appearance as the active profile of the profile store, the form `appearanceBootScript` reads. */
export function createWorkbenchAppearanceStore(
  storage: AppearanceProfileStorage = createLocalStorageProfileStorage(),
): WorkbenchAppearanceStore {
  const registry = WORKBENCH_APPEARANCE_REGISTRY;
  const policy = definePolicy({}, registry);
  const defaults = parseAppearance('{}', registry).appearance;

  return {
    load() {
      const store = createProfileStore(storage, registry);
      return store.active?.appearance ?? (store.repairs.length > 0 ? defaults : undefined);
    },
    save(appearance) {
      try {
        const stored = storage.get(APPEARANCE_PROFILE_STORAGE_KEY);
        if (stored === undefined) return false;
        // Replacing the profile takes several store changes. Make them in memory and write the result once, so a
        // failed or interrupted save leaves the previous choices in place.
        const draft = createMemoryProfileStorage();
        if (stored !== null) draft.set(APPEARANCE_PROFILE_STORAGE_KEY, stored);
        const profiles = createProfileStore(draft, registry);
        const previous = profiles.list().find((profile) => profile.name === WORKBENCH_PROFILE_NAME);
        if (previous) profiles.remove(previous.id);
        profiles.select(profiles.save(WORKBENCH_PROFILE_NAME, resolveAppearance(policy, appearance, defaults).value).id);
        const next = draft.get(APPEARANCE_PROFILE_STORAGE_KEY);
        // The profile store does not rewrite a value from a newer schema version.
        if (!profiles.lastPersistenceSucceeded || typeof next !== 'string') return false;
        const result: unknown = storage.set(APPEARANCE_PROFILE_STORAGE_KEY, next);
        return result !== false;
      } catch {
        return false;
      }
    },
  };
}

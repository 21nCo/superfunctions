import {
  APPEARANCE_AXES,
  APPEARANCE_PROFILE_STORAGE_KEY,
  AppearanceProfileError,
  createLocalStorageProfileStorage,
  createMemoryProfileStorage,
  createProfileStore,
  definePolicy,
  parseAppearance,
  resolveAppearance,
  type AppearanceAxis,
  type AppearancePolicy,
  type AppearanceProfile,
  type AppearanceProfileRegistry,
  type AppearanceProfileStorage,
  type AppearanceProfileStore,
  type AppearanceValue,
  type SavedAppearance,
} from '@uifn/theme';

// The id marks the one profile the workbench owns; a profile that only shares its name belongs to someone else.
const WORKBENCH_PROFILE_ID = 'uifn-workbench';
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
  /**
   * Saves the choices as the active profile. Only the axes changed since this page's last load or save are written
   * over what is stored now, so a page opened earlier keeps newer choices. Returns false when they could not be stored.
   */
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

/**
 * The policy of the scheme-only page: every axis but the colour scheme is fixed. Its shape follows the query only while
 * nothing has been saved, as in `seedAppearance`.
 */
export function schemeOnlyPolicy(saved: SavedAppearance | undefined, query: WorkbenchAppearanceQuery): AppearancePolicy {
  return definePolicy({
    shape: { mode: 'fixed', value: (saved ? undefined : query.shape) ?? 'soft' },
    typeface: { mode: 'fixed', value: 'system' },
    size: { mode: 'fixed', value: 1 },
    density: { mode: 'fixed', value: 'comfortable' },
  }, WORKBENCH_APPEARANCE_REGISTRY);
}

type AxisValues = Partial<Record<AppearanceAxis, unknown>>;

function axisValues({ scheme, ...rest }: SavedAppearance): AxisValues {
  return { ...rest, 'scheme.mode': scheme?.mode, 'scheme.light': scheme?.light, 'scheme.dark': scheme?.dark };
}

/** `latest` with the axes that differ between `previous` and `next`. An axis `next` leaves out returns to its default. */
function mergeChanges(latest: SavedAppearance, previous: SavedAppearance, next: SavedAppearance): SavedAppearance {
  const before = axisValues(previous);
  const after = axisValues(next);
  let changed = APPEARANCE_AXES.filter((axis) => before[axis] !== after[axis]);
  // A reset sets no axis, it only leaves them out, so it covers every axis left out and not just those this page knew.
  if (changed.every((axis) => after[axis] === undefined)) changed = APPEARANCE_AXES.filter((axis) => after[axis] === undefined);
  const merged = axisValues(latest);
  for (const axis of changed) merged[axis] = after[axis];
  const { 'scheme.mode': mode, 'scheme.light': light, 'scheme.dark': dark, ...rest } = merged;
  return { ...rest, scheme: { mode, light, dark } } as SavedAppearance;
}

/** Saves under the workbench name, or the first free numbered one when another profile already uses it. */
function saveProfile(profiles: AppearanceProfileStore, appearance: AppearanceValue): AppearanceProfile {
  for (let number = 1; ; number += 1) {
    try {
      return profiles.save(number === 1 ? WORKBENCH_PROFILE_NAME : `${WORKBENCH_PROFILE_NAME} ${number}`, appearance);
    } catch (error) {
      // Each stored profile can take one name, so a free one comes up within that many tries.
      if (!(error instanceof AppearanceProfileError && error.code === 'duplicate-name') || number > profiles.list().length) throw error;
    }
  }
}

/**
 * Keeps the workbench appearance as the active profile of the profile store, the form `appearanceBootScript` reads.
 * `query` is what the page was seeded with, so its seeded choices do not count as changes the user made.
 */
export function createWorkbenchAppearanceStore(
  storage: AppearanceProfileStorage = createLocalStorageProfileStorage(),
  query: WorkbenchAppearanceQuery = {},
): WorkbenchAppearanceStore {
  const registry = WORKBENCH_APPEARANCE_REGISTRY;
  const policy = definePolicy({}, registry);
  const defaults = parseAppearance('{}', registry).appearance;
  // The choices this page last loaded or saved. A failed save leaves it, so the next save includes that change.
  let previous = seedAppearance(undefined, query);

  function readSaved(profiles: AppearanceProfileStore, stored: string | null | undefined): AppearanceValue | undefined {
    if (profiles.active) return profiles.active.appearance;
    if (profiles.repairs.length > 0) return defaults;
    // The profile store does not report a missing activeId. With no repairs, the value is an object it could read.
    return typeof stored === 'string' && !Object.hasOwn(JSON.parse(stored) as object, 'activeId') ? defaults : undefined;
  }

  /** The profile store over an in-memory copy of the stored value. */
  function openDraft(stored: string | null | undefined) {
    const draft = createMemoryProfileStorage();
    if (typeof stored === 'string') draft.set(APPEARANCE_PROFILE_STORAGE_KEY, stored);
    return { draft, profiles: createProfileStore(draft, { ...registry, createId: () => WORKBENCH_PROFILE_ID }) };
  }

  return {
    load() {
      const stored = storage.get(APPEARANCE_PROFILE_STORAGE_KEY);
      const saved = readSaved(openDraft(stored).profiles, stored);
      previous = seedAppearance(saved, query);
      return saved;
    },
    save(appearance) {
      try {
        const stored = storage.get(APPEARANCE_PROFILE_STORAGE_KEY);
        if (stored === undefined) return false;
        // Replacing the profile takes several store changes. Make them in memory and write the result once, so a
        // failed or interrupted save leaves the previous choices in place.
        const { draft, profiles } = openDraft(stored);
        const latest = readSaved(profiles, stored);
        const choices = latest ? mergeChanges(latest, previous, appearance) : appearance;
        profiles.remove(WORKBENCH_PROFILE_ID);
        profiles.select(saveProfile(profiles, resolveAppearance(policy, choices, defaults).value).id);
        const next = draft.get(APPEARANCE_PROFILE_STORAGE_KEY);
        // The profile store does not rewrite a value from a newer schema version.
        if (!profiles.lastPersistenceSucceeded || typeof next !== 'string') return false;
        const result: unknown = storage.set(APPEARANCE_PROFILE_STORAGE_KEY, next);
        if (result === false) return false;
        previous = appearance;
        return true;
      } catch {
        return false;
      }
    },
  };
}

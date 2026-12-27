import {
  APPEARANCE_AXES,
  APPEARANCE_PROFILE_STORAGE_KEY,
  AppearanceProfileError,
  createLocalStorageProfileStorage,
  createMemoryProfileStorage,
  createProfileStore,
  definePolicy,
  editableAxes,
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
  /** The saved choices, or undefined when nothing has been saved or the stored value, or its appearance, is corrupted. */
  active(): AppearanceValue | undefined;
  /**
   * Saves the choices as the active profile. Only the axes changed since this page's last load or save are written
   * over what is stored now, so a page opened earlier keeps newer choices. With nothing stored, every axis the page
   * lets the user edit is written. Returns false when they could not be stored.
   */
  save(appearance: SavedAppearance): boolean;
  /** Saves only the mode on the Workbench profile, even if another profile is selected. Returns the choices to show. */
  saveMode(mode: 'light' | 'dark'): SavedAppearance;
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

/** The axes the settings offer under `policy`. They have no direction or contrast setting, and a reset keeps both. */
function offeredAxes(policy: AppearancePolicy): readonly AppearanceAxis[] {
  return editableAxes(policy).filter((axis) => axis !== 'direction' && axis !== 'contrast');
}

/** The axes the user changed between `previous` and `next`. */
function changedAxes(
  previous: SavedAppearance,
  next: SavedAppearance,
  offered: readonly AppearanceAxis[],
): readonly AppearanceAxis[] {
  const before = axisValues(previous);
  const after = axisValues(next);
  // A choice sets at least one offered axis and a reset leaves them all out. A reset covers every offered axis, not
  // just those this page knew, and no other axis.
  const isReset = offered.every((axis) => after[axis] === undefined);
  return isReset ? offered : APPEARANCE_AXES.filter((axis) => before[axis] !== after[axis]);
}

/** `latest` with the `changed` axes taken from `next`. An axis `next` leaves out returns to its default. */
function mergeChanges(latest: SavedAppearance, next: SavedAppearance, changed: Iterable<AppearanceAxis>): SavedAppearance {
  const after = axisValues(next);
  const merged = axisValues(latest);
  for (const axis of changed) merged[axis] = after[axis];
  const { 'scheme.mode': mode, 'scheme.light': light, 'scheme.dark': dark, ...rest } = merged;
  return { ...rest, scheme: { mode, light, dark } } as SavedAppearance;
}

/** Whether a stored object the profile store could parse comes from a newer schema version than 1. */
function isNewerVersion(stored: string | null | undefined): boolean {
  const { schemaVersion } = JSON.parse(stored ?? '{}') as { schemaVersion?: unknown };
  return typeof schemaVersion === 'number' && schemaVersion > 1;
}

function storedRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Whether the active profile's stored appearance is no object. The boot script skips it; the profile store shows defaults. */
function isActiveAppearanceCorrupt(profiles: AppearanceProfileStore, stored: string | null | undefined): boolean {
  const active = profiles.active;
  if (!active || typeof stored !== 'string') return false;

  let rows: unknown[] | undefined;
  return profiles.repairs.some(({ path, reason }) => {
    if (reason !== 'invalid-field') return false;
    const index = /^profiles\[(\d+)\]\.appearance$/.exec(path)?.[1];
    if (index === undefined) return false;
    if (!rows) {
      const envelope = JSON.parse(stored) as { profiles?: unknown } | null;
      rows = Array.isArray(envelope?.profiles) ? envelope.profiles : [];
    }
    const row = rows[Number(index)] as { id?: unknown; appearance?: unknown } | null | undefined;
    if (row?.id !== active.id) return false;
    const { appearance } = row;
    return appearance === null || typeof appearance !== 'object' || Array.isArray(appearance);
  });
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
 * `query` is what the page was seeded with, so its seeded choices do not count as changes the user made. `pagePolicy` is
 * the page's own policy: a reset clears, and a first save stores, only the axes it lets the user edit.
 */
export function createWorkbenchAppearanceStore(
  storage: AppearanceProfileStorage = createLocalStorageProfileStorage(),
  query: WorkbenchAppearanceQuery = {},
  pagePolicy: AppearancePolicy = definePolicy({}, WORKBENCH_APPEARANCE_REGISTRY),
): WorkbenchAppearanceStore {
  const registry = WORKBENCH_APPEARANCE_REGISTRY;
  const policy = definePolicy({}, registry);
  const defaults = parseAppearance('{}', registry).appearance;
  const offered = offeredAxes(pagePolicy);
  // The choices this page last loaded or tried to save, and the axes changed since its last load or successful save.
  // A failed save keeps its axes, so the next save writes them even when a choice is back at its loaded value.
  let previous = seedAppearance(undefined, query);
  const unsaved = new Set<AppearanceAxis>();

  function readActive(profiles: AppearanceProfileStore, stored: string | null | undefined): AppearanceValue | undefined {
    // The profile store still offers the rows of a value whose version it does not know. Only a newer version is trusted.
    const unknownVersion = profiles.repairs.some((repair) => repair.path === 'schemaVersion');
    if (unknownVersion && !isNewerVersion(stored)) return undefined;
    return isActiveAppearanceCorrupt(profiles, stored) ? undefined : profiles.active?.appearance;
  }

  function readSaved(profiles: AppearanceProfileStore, stored: string | null | undefined): AppearanceValue | undefined {
    const active = readActive(profiles, stored);
    if (active) return active;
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

  /** Replace and select the Workbench row in memory, then write the complete change once. */
  function persistProfile(draft: AppearanceProfileStorage, profiles: AppearanceProfileStore, choices: SavedAppearance): boolean {
    profiles.remove(WORKBENCH_PROFILE_ID);
    profiles.select(saveProfile(profiles, resolveAppearance(policy, choices, defaults).value).id);
    const next = draft.get(APPEARANCE_PROFILE_STORAGE_KEY);
    // The profile store does not rewrite a value from a newer schema version.
    if (!profiles.lastPersistenceSucceeded || typeof next !== 'string') return false;
    const result: unknown = storage.set(APPEARANCE_PROFILE_STORAGE_KEY, next);
    return result !== false;
  }

  return {
    load() {
      const stored = storage.get(APPEARANCE_PROFILE_STORAGE_KEY);
      const saved = readSaved(openDraft(stored).profiles, stored);
      previous = seedAppearance(saved, query);
      unsaved.clear();
      return saved;
    },
    active() {
      const stored = storage.get(APPEARANCE_PROFILE_STORAGE_KEY);
      return readActive(openDraft(stored).profiles, stored);
    },
    save(appearance) {
      for (const axis of changedAxes(previous, appearance, offered)) unsaved.add(axis);
      previous = appearance;
      try {
        const stored = storage.get(APPEARANCE_PROFILE_STORAGE_KEY);
        if (stored === undefined) return false;
        const { draft, profiles } = openDraft(stored);
        const latest = readSaved(profiles, stored);
        // The first save also stores the choices seeded from the query, but only on the axes this page lets the user edit.
        const choices = mergeChanges(latest ?? {}, appearance, latest ? unsaved : editableAxes(pagePolicy));
        if (!persistProfile(draft, profiles, choices)) return false;
        unsaved.clear();
        return true;
      } catch {
        return false;
      }
    },
    saveMode(mode) {
      const key = APPEARANCE_PROFILE_STORAGE_KEY;
      let choices: SavedAppearance = { scheme: { mode } };
      try {
        let stored = storage.get(key);
        for (let attempt = 0; attempt < 3 && stored !== undefined; attempt += 1) {
          const { profiles } = openDraft(stored);
          const workbench = profiles.list().find(({ id }) => id === WORKBENCH_PROFILE_ID);
          const saved = workbench?.appearance ?? readSaved(profiles, stored);
          choices = { ...saved, scheme: { ...saved?.scheme, mode } };

          // Use the original rows so editing one choice does not discard unrecognized fields or repair other rows.
          const envelope = stored !== null && !profiles.repairs.some(({ reason }) => reason === 'invalid-json')
            ? storedRecord(JSON.parse(stored)) : undefined;
          const version = envelope?.schemaVersion;
          if (typeof version === 'number' && version > 1) break;

          const rows: unknown[] = Array.isArray(envelope?.profiles) ? envelope.profiles : [];
          const row = rows.map(storedRecord).find((entry) => entry?.id === WORKBENCH_PROFILE_ID && (
            !workbench || (typeof entry.name === 'string' && entry.name.trim() === workbench.name)
          ));
          if (row) {
            const appearance = storedRecord(row.appearance);
            row.appearance = { ...appearance, scheme: { ...storedRecord(appearance?.scheme), mode } };
          } else {
            rows.push(saveProfile(profiles, resolveAppearance(policy, choices, defaults).value));
          }
          const next = JSON.stringify({ ...envelope, schemaVersion: 1, activeId: WORKBENCH_PROFILE_ID, profiles: rows });

          // Retry from the latest snapshot if another page saved while this change was being prepared.
          const live = storage.get(key);
          if (live === stored) {
            storage.set(key, next);
            break;
          }
          stored = live;
        }
      } catch {
        // The toggle still updates the current page when storage fails.
      }
      return choices;
    },
  };
}

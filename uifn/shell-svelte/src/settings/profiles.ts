import {
  AppearanceProfileError,
  FIRST_PARTY_THEMES,
  type AppearancePolicy,
  type AppearanceProfileRegistry,
  type AppearanceValue,
  type SavedAppearance,
} from '@uifn/theme';
import {
  deriveSchemeFamilies,
  effectiveAppearance,
  extendLabels,
  freezeLabels,
  type FrozenLabels,
  registryDefaults,
  schemeChoices,
  selectedFamily,
  humanize,
  type AppearanceSchemeFamily,
  type AppearanceSettingsLabels,
} from './appearance.js';

export type AppearanceProfileNameError = 'empty-name' | 'name-too-long' | 'duplicate-name';

export interface AppearanceProfilesLabels {
  /** The label of the name field for a new profile. */
  name: string;
  save: string;
  /** Names the list of saved profiles. */
  list: string;
  /** Shown when no profile is saved. */
  empty: string;
  /** Marks the profile in use. */
  active: string;
  /** Shown when the current appearance is not a saved profile, such as after deleting the active one. */
  unsaved: string;
  /** Shown when the store could not keep the last change. */
  notPersisted: string;
  /** Shown when appearanceStore could not save an applied profile's appearance. */
  appearanceNotSaved: string;
  apply: string;
  applyProfile: (name: string) => string;
  rename: string;
  renameProfile: (name: string) => string;
  /** The label of the field that renames a profile. */
  renameField: (name: string) => string;
  renameSave: string;
  renameCancel: string;
  delete: string;
  deleteProfile: (name: string) => string;
  deleteTitle: (name: string) => string;
  deleteDescription: string;
  /** Replaces deleteDescription when the profile in use is deleted. */
  deleteActiveDescription: string;
  deleteConfirm: string;
  deleteCancel: string;
  /** Shown when saving or renaming fails for a reason other than the name. */
  saveFailed: string;
  /** Profile name validation messages. */
  errors: Record<AppearanceProfileNameError, string>;
  /** Each profile's summary. */
  summaryScheme: string;
  summaryShape: string;
  summaryTypeface: string;
  summarySize: string;
  /** The summary's typeface when a profile uses the default one. */
  defaultTypeface: string;
}

/** Label overrides: any string, and any part of the `errors` map, which extends the defaults. */
export type AppearanceProfilesLabelOverrides = {
  [K in keyof AppearanceProfilesLabels]?: AppearanceProfilesLabels[K] extends Record<string, string>
    ? Partial<AppearanceProfilesLabels[K]>
    : AppearanceProfilesLabels[K];
};

export const DEFAULT_APPEARANCE_PROFILES_LABELS: FrozenLabels<AppearanceProfilesLabels> = freezeLabels({
  name: 'Profile name',
  save: 'Save current appearance',
  list: 'Saved profiles',
  empty: 'No saved profiles yet.',
  active: 'Active',
  unsaved: 'The current appearance is not saved as a profile.',
  notPersisted: 'Profiles could not be stored on this device, so this change lasts only until the page is closed.',
  appearanceNotSaved: 'The applied appearance could not be saved on this device, so it lasts only until the page is closed.',
  apply: 'Apply',
  applyProfile: (name: string) => `Apply ${name}`,
  rename: 'Rename',
  renameProfile: (name: string) => `Rename ${name}`,
  renameField: (name: string) => `New name for ${name}`,
  renameSave: 'Save name',
  renameCancel: 'Cancel',
  delete: 'Delete',
  deleteProfile: (name: string) => `Delete ${name}`,
  deleteTitle: (name: string) => `Delete “${name}”?`,
  deleteDescription: 'The profile is removed. This cannot be undone.',
  deleteActiveDescription: 'The profile is removed. The current appearance stays as it is, but is no longer saved as a profile.',
  deleteConfirm: 'Delete',
  deleteCancel: 'Cancel',
  saveFailed: 'The profile could not be saved. Try again.',
  errors: {
    'empty-name': 'Enter a profile name.',
    'name-too-long': 'Use 60 or fewer characters for the profile name.',
    'duplicate-name': 'A profile already uses that name.',
  },
  summaryScheme: 'Color scheme',
  summaryShape: 'Shape',
  summaryTypeface: 'Typeface',
  summarySize: 'Interface size',
  defaultTypeface: 'Default',
});

/** Labels with overrides applied: the `errors` map extends the defaults, and undefined overrides are ignored. */
export function mergeProfileLabels(overrides: AppearanceProfilesLabelOverrides | undefined): AppearanceProfilesLabels {
  return extendLabels<AppearanceProfilesLabels>(DEFAULT_APPEARANCE_PROFILES_LABELS, overrides);
}

/** The message for a store error, or undefined when the error is not about the profile name. */
export function nameErrorMessage(error: unknown, labels: AppearanceProfilesLabels): string | undefined {
  if (!(error instanceof AppearanceProfileError)) return undefined;
  if (error.code === 'empty-name' || error.code === 'name-too-long' || error.code === 'duplicate-name') {
    return labels.errors[error.code];
  }
  return undefined;
}

/**
 * The appearance a new profile saves: the choices made, with choices never made filled in from the policy's defaults,
 * as the screen shows them. Without a policy the store fills them in from the registry defaults.
 */
export function profileAppearance(
  saved: SavedAppearance | undefined,
  registry: AppearanceProfileRegistry,
  policy?: AppearancePolicy,
): AppearanceValue {
  // Without a policy the choices go to the store as they are, which reads them as it reads any saved appearance.
  if (!policy) return (saved ?? {}) as AppearanceValue;
  // Read only when the store reads the appearance, after it has checked the name: each choice is read once, and a
  // getter that throws fails the save there.
  let merged: Record<string, unknown> | undefined;
  const value = () => (merged ??= withPolicyDefaults(saved ?? {}, registry, policy) as unknown as Record<string, unknown>);
  const lazy: Record<string, unknown> = {};
  for (const key of ['scheme', ...TOP_LEVEL_CHOICES]) {
    Object.defineProperty(lazy, key, { enumerable: true, get: () => value()[key] });
  }
  return lazy as unknown as AppearanceValue;
}

const TOP_LEVEL_CHOICES = ['shape', 'typeface', 'size', 'density', 'direction', 'contrast'] as const;

function withPolicyDefaults(saved: SavedAppearance, registry: AppearanceProfileRegistry, policy: AppearancePolicy): AppearanceValue {
  // The choices made are read once each, as the store reads them: by plain property access (getters and callable
  // objects included), the scheme and the other fields first, then the scheme's sides. A scheme the store cannot read
  // sides from counts as no scheme, as it does for the store and the screen.
  const savedScheme = read(saved, 'scheme');
  const choices: Record<string, unknown> = {};
  for (const key of TOP_LEVEL_CHOICES) {
    const value = read(saved, key);
    if (value !== undefined) choices[key] = value;
  }
  const scheme: Record<string, unknown> = {};
  for (const key of ['mode', 'light', 'dark'] as const) {
    const value = read(savedScheme, key);
    if (value !== undefined) scheme[key] = value;
  }
  choices.scheme = scheme;
  // The policy resolves that plain copy as the screen does: a choice it allows is kept, one it rejects and one never
  // made give way to its defaults. The whole resolved appearance is saved, so a store with other defaults still
  // records what the screen showed.
  const shown = effectiveAppearance(policy, choices as SavedAppearance, registryDefaults(registry));
  const result: Record<string, unknown> = { scheme: { ...shown.scheme } };
  for (const key of TOP_LEVEL_CHOICES) {
    if (shown[key] !== undefined) result[key] = shown[key];
  }
  return result as unknown as AppearanceValue;
}

function read(source: unknown, key: string): unknown {
  return source !== null && (typeof source === 'object' || typeof source === 'function')
    ? (source as Record<string, unknown>)[key]
    : undefined;
}

export interface ProfileSummaryItem {
  readonly part: 'scheme' | 'shape' | 'typeface' | 'size';
  readonly label: string;
  readonly value: string;
}

// A family that lists the theme on the given side names it first, then one that lists it on either side.
function themeName(families: readonly AppearanceSchemeFamily[], id: string, side: 'light' | 'dark'): string {
  return (families.find((family) => family[side] === id) ??
    families.find((family) => family.light === id || family.dark === id))?.label ?? humanize(id);
}

/** A profile's scheme, shape, typeface and size, named as the appearance screen names them. */
export function profileSummary(
  appearance: AppearanceValue,
  registry: AppearanceProfileRegistry,
  families: readonly AppearanceSchemeFamily[] | undefined,
  labels: AppearanceProfilesLabels,
  appearanceLabels: AppearanceSettingsLabels,
  policy?: AppearancePolicy,
): ProfileSummaryItem[] {
  // Under the settings policy a profile is summarised as applying it shows it: choices the policy no longer allows
  // give way to its defaults.
  if (policy) appearance = effectiveAppearance(policy, appearance, registryDefaults(registry));
  const { mode, light, dark } = appearance.scheme;
  // The picker's families under the policy; without one, derived from every registered theme as an open policy groups
  // them, so a theme with a family of its own keeps it.
  const choices = policy ? schemeChoices(policy, registry, families, appearanceLabels.families) : undefined;
  const picked = choices?.all ?? [];
  const derived = () => deriveSchemeFamilies(registry, [
    ...Object.keys(FIRST_PARTY_THEMES), ...Object.keys(registry.themes ?? {}), light, dark,
  ], appearanceLabels.families);
  const named = picked.length > 0 ? picked : families ?? derived();
  // In light or dark mode a family names the scheme only when its theme for that mode is the one shown: a side the
  // picker cannot change, such as one the policy fixes, may differ from the family's. In system mode the picker's
  // family names it, as the screen shows it selected.
  const shows = (family: AppearanceSchemeFamily) =>
    (mode !== 'light' || family.light === light) && (mode !== 'dark' || family.dark === dark);
  const selected = choices?.paired ? selectedFamily(choices, appearance) : undefined;
  // A selected family that does not show the mode's theme names no theme either, not even by its other side.
  const naming = selected && !shows(selected) ? named.filter((family) => family !== selected) : named;
  // A family that lists the theme on the mode's side names it. One that lists it only on its other side names it only
  // when users can pick that side, so the name does not follow an unused theme. Otherwise, as for a theme the picker
  // does not offer, such as one the policy fixes, its family among every registered theme names it.
  const editable = (side: 'light' | 'dark') => !policy || policy.axes[`scheme.${side}`].mode === 'editable';
  const nameOf = (id: string, side: 'light' | 'dark') =>
    naming.find((family) => family[side] === id)?.label ??
    (editable(side) && naming.some((family) => family.light === id || family.dark === id)
      ? themeName(naming, id, side)
      : themeName(derived(), id, side));
  const lightName = nameOf(light, 'light');
  const darkName = nameOf(dark, 'dark');
  // A paired picker names the family it would show selected; otherwise the family that pairs exactly these themes.
  const pair = (selected && shows(selected) ? selected : undefined) ??
    named.find((family) => family.light === light && family.dark === dark);
  const themes = pair?.label ?? (mode === 'light' ? lightName
    : mode === 'dark' ? darkName
    : lightName === darkName ? lightName : `${lightName} / ${darkName}`);
  const modeName = appearanceLabels.modes[mode] ?? humanize(mode);
  const face = appearance.typeface === undefined ? undefined
    : (registry.typefaces ?? []).find((item) => item.id === appearance.typeface)?.label ?? humanize(appearance.typeface);
  return [
    { part: 'scheme', label: labels.summaryScheme, value: `${modeName} · ${themes}` },
    { part: 'shape', label: labels.summaryShape, value: appearanceLabels.shapes[appearance.shape] ?? humanize(appearance.shape) },
    { part: 'typeface', label: labels.summaryTypeface, value: face ?? labels.defaultTypeface },
    { part: 'size', label: labels.summarySize, value: appearanceLabels.sizeValue(appearance.size) },
  ];
}

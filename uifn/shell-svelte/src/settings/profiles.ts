import {
  AppearanceProfileError,
  FIRST_PARTY_THEMES,
  type AppearancePolicy,
  type AppearanceProfileRegistry,
  type AppearanceValue,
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

export interface ProfileSummaryItem {
  readonly part: 'scheme' | 'shape' | 'typeface' | 'size';
  readonly label: string;
  readonly value: string;
}

function themeName(families: readonly AppearanceSchemeFamily[], id: string): string {
  return families.find((family) => family.light === id || family.dark === id)?.label ?? humanize(id);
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
  const named = picked.length > 0 ? picked : families ?? deriveSchemeFamilies(registry, [
    ...Object.keys(FIRST_PARTY_THEMES), ...Object.keys(registry.themes ?? {}), light, dark,
  ], appearanceLabels.families);
  const lightName = themeName(named, light);
  const darkName = themeName(named, dark);
  // A family that pairs exactly these themes names them in every mode, as the paired picker does.
  // A paired picker names the family it would show selected; otherwise the family that pairs exactly these themes.
  const pair = (choices?.paired ? selectedFamily(choices, appearance) : undefined) ??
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

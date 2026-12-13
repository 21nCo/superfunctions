import {
  FIRST_PARTY_THEMES,
  createAppearance,
  definePolicy,
  parseAppearance,
  resolveAppearance,
  type AppearanceAxis,
  type AppearancePolicy,
  type AppearanceProfileRegistry,
  type AppearanceSize,
  type AppearanceValue,
  type SavedAppearance,
  type ThemeDensity,
  type ThemePreference,
} from '@uifn/theme';

/** A light theme and a dark theme offered together, such as a product's standard pair. */
export interface AppearanceSchemeFamily {
  readonly id: string;
  readonly label: string;
  /** A registered theme id used in light mode. */
  readonly light?: string;
  /** A registered theme id used in dark mode. */
  readonly dark?: string;
}

export interface AppearanceSettingsLabels {
  mode: string;
  modes: Record<ThemePreference, string>;
  scheme: string;
  lightScheme: string;
  darkScheme: string;
  shape: string;
  shapes: Record<string, string>;
  typeface: string;
  size: string;
  sizeValue: (size: AppearanceSize) => string;
  density: string;
  densities: Record<ThemeDensity, string>;
  /** Names of derived colour scheme families by family id, such as `uifn` for the standard pair. */
  families: Record<string, string>;
  reset: string;
  /** Shown when the policy fixes every setting this screen offers. */
  empty: string;
}

/** Label overrides: any string, and any part of a label map, which extends the defaults. */
export type AppearanceSettingsLabelOverrides = {
  [K in keyof AppearanceSettingsLabels]?: AppearanceSettingsLabels[K] extends Record<string, string>
    ? Partial<AppearanceSettingsLabels[K]>
    : AppearanceSettingsLabels[K];
};

/** Labels that cannot change: label maps such as `families` are read-only too. */
export type FrozenLabels<T> = {
  readonly [K in keyof T]: T[K] extends Record<string, string> ? Readonly<T[K]> : T[K];
};

/** Whether a store's answer is a promise or another thenable, so its outcome arrives later. */
export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function';
}

/** Freezes a set of labels and each label map inside it, so no consumer can change the defaults for later instances. */
export function freezeLabels<T extends object>(labels: T): FrozenLabels<T> {
  for (const value of Object.values(labels)) {
    if (value !== null && typeof value === 'object') Object.freeze(value);
  }
  return Object.freeze(labels);
}

export const DEFAULT_APPEARANCE_SETTINGS_LABELS: FrozenLabels<AppearanceSettingsLabels> = freezeLabels({
  mode: 'Mode',
  modes: { light: 'Light', dark: 'Dark', system: 'System' },
  scheme: 'Color scheme',
  lightScheme: 'Light color scheme',
  darkScheme: 'Dark color scheme',
  shape: 'Shape',
  shapes: { square: 'Square', soft: 'Soft', round: 'Round' },
  typeface: 'Typeface',
  size: 'Interface size',
  sizeValue: (size: AppearanceSize) => `${Math.round(size * 100)}%`,
  density: 'Density',
  densities: { compact: 'Compact', comfortable: 'Comfortable', spacious: 'Spacious' },
  families: { uifn: 'Standard', 'uifn-high-contrast': 'High contrast' },
  reset: 'Reset to defaults',
  empty: 'These appearance settings are managed for you.',
});

/** The axes this screen offers, in display order. Direction and contrast are not user appearance choices here. */
export const SETTINGS_AXES = Object.freeze([
  'scheme.mode', 'scheme.light', 'scheme.dark', 'shape', 'typeface', 'size', 'density',
] as const satisfies readonly AppearanceAxis[]);

export function humanize(id: string): string {
  const words = id.split(/[-_\s]+/).filter(Boolean).join(' ');
  return words ? words[0].toLocaleUpperCase() + words.slice(1) : id;
}

/** The appearance the registry starts from before any policy applies: its configured defaults. */
export function registryDefaults(registry: AppearanceProfileRegistry = {}): AppearanceValue {
  return parseAppearance('{}', registry).appearance;
}

/** Labels with overrides applied: maps such as `families` extend the defaults, and undefined overrides are ignored. */
export function mergeLabels(overrides: AppearanceSettingsLabelOverrides | undefined): AppearanceSettingsLabels {
  return extendLabels<AppearanceSettingsLabels>(DEFAULT_APPEARANCE_SETTINGS_LABELS, overrides);
}

/**
 * Defaults with overrides applied: label maps extend the default maps, and undefined overrides, at the top level or
 * inside a map, are ignored.
 */
export function extendLabels<T extends object>(defaults: Readonly<T>, overrides: object | undefined): T {
  const merged: Record<string, unknown> = { ...defaults };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) continue;
    const base = merged[key];
    merged[key] = base !== null && typeof base === 'object' && value !== null && typeof value === 'object'
      ? { ...base, ...withoutUndefined(value) }
      : value;
  }
  return merged as T;
}

function withoutUndefined(map: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(map).filter(([, value]) => value !== undefined));
}

/** The effective appearance: the saved choices under the policy, filled in from the registry defaults. */
export function effectiveAppearance(policy: AppearancePolicy, saved: SavedAppearance | undefined, defaults: AppearanceValue): AppearanceValue {
  return resolveAppearance(policy, saved, defaults).value;
}

export function axisValue(value: AppearanceValue, axis: AppearanceAxis): unknown {
  if (axis === 'scheme.mode') return value.scheme.mode;
  if (axis === 'scheme.light') return value.scheme.light;
  if (axis === 'scheme.dark') return value.scheme.dark;
  return value[axis];
}

type MutableSaved = { -readonly [Key in keyof SavedAppearance]?: SavedAppearance[Key] } & { scheme?: Record<string, unknown> };

// Reads only own data properties, as resolveAppearance does: getters are skipped and errors from proxy traps are
// caught. A Svelte $state proxy reports its fields through this trap too, so reading them here tracks them.
function ownData(source: unknown, key: string): unknown {
  if (source === null || typeof source !== 'object') return undefined;
  try {
    // `in` first: a reactive proxy (Svelte $state) then tracks a key that is missing now and added later.
    if (!(key in source)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    // Read a data property through normal access too, so a reactive proxy (Svelte $state) tracks it.
    return descriptor && 'value' in descriptor ? (source as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

// Copies the known choices of a saved appearance (possibly read back from storage) without keeping references to it.
function copySaved(saved: SavedAppearance | undefined): MutableSaved {
  const copy: MutableSaved = {};
  const scheme = ownData(saved, 'scheme');
  if (scheme !== null && typeof scheme === 'object') {
    const next: Record<string, unknown> = {};
    for (const key of ['mode', 'light', 'dark']) {
      const value = ownData(scheme, key);
      if (value !== undefined) next[key] = value;
    }
    copy.scheme = next;
  }
  for (const key of ['shape', 'typeface', 'size', 'density', 'direction', 'contrast']) {
    const value = ownData(saved, key);
    if (value !== undefined) (copy as Record<string, unknown>)[key] = value;
  }
  return copy;
}

/** The saved appearance with one axis changed. Other saved choices are kept, even ones the policy overrides. */
export function withChoices(saved: SavedAppearance | undefined, choices: Partial<Record<AppearanceAxis, unknown>>): SavedAppearance {
  const next = copySaved(saved);
  for (const [axis, value] of Object.entries(choices) as [AppearanceAxis, unknown][]) {
    if (axis.startsWith('scheme.')) next.scheme = { ...next.scheme, [axis.slice(7)]: value };
    else (next as Record<string, unknown>)[axis] = value;
  }
  return next as SavedAppearance;
}

/** The saved appearance without the choices users may change here, so the policy defaults apply again. */
export function withoutEditableChoices(saved: SavedAppearance | undefined, policy: AppearancePolicy): SavedAppearance {
  const next = copySaved(saved);
  for (const axis of SETTINGS_AXES) {
    if (policy.axes[axis].mode !== 'editable') continue;
    if (axis.startsWith('scheme.')) delete next.scheme?.[axis.slice(7)];
    else delete (next as Record<string, unknown>)[axis];
  }
  if (next.scheme && Object.keys(next.scheme).length === 0) delete next.scheme;
  return next as SavedAppearance;
}

export function editableOptions<T>(policy: AppearancePolicy, axis: AppearanceAxis): readonly T[] | undefined {
  const rule = policy.axes[axis];
  return rule.mode === 'editable' ? rule.options as readonly T[] : undefined;
}

function registeredTheme(registry: AppearanceProfileRegistry, id: string) {
  return registry.themes?.[id]?.theme ?? (FIRST_PARTY_THEMES as Record<string, (typeof FIRST_PARTY_THEMES)[keyof typeof FIRST_PARTY_THEMES] | undefined>)[id];
}

/** Whether a theme is a light or a dark one: its token mode, or an id ending in `-dark`. */
export function themeSide(registry: AppearanceProfileRegistry, id: string): 'light' | 'dark' {
  const mode = registeredTheme(registry, id)?.mode;
  if (mode === 'light' || mode === 'high-contrast-light') return 'light';
  if (mode === 'dark' || mode === 'high-contrast-dark') return 'dark';
  return /-dark$/.test(id) ? 'dark' : 'light';
}

/**
 * Groups theme ids into families by their id without a `-light` or `-dark` suffix. A theme whose id is the stem
 * itself claims that family first, whatever the order; another theme for a side already taken gets a family of
 * its own.
 */
export function deriveSchemeFamilies(
  registry: AppearanceProfileRegistry,
  ids: readonly string[],
  labels: Readonly<Record<string, string>> = DEFAULT_APPEARANCE_SETTINGS_LABELS.families,
): AppearanceSchemeFamily[] {
  const unique = [...new Set(ids)];
  const stemOf = (id: string) => id.replace(/-(light|dark)$/, '');
  const families = new Map<string, { id: string; light?: string; dark?: string; order: number }>();
  const claimants = [...unique.filter((id) => stemOf(id) === id), ...unique.filter((id) => stemOf(id) !== id)];
  for (const id of claimants) {
    const side = themeSide(registry, id);
    const stem = stemOf(id);
    let key = stem;
    for (let count = 1; families.get(key)?.[side] !== undefined; count += 1) key = count === 1 ? id : `${id}-${count}`;
    const family = families.get(key) ?? { id: key, order: Infinity };
    family[side] = id;
    family.order = Math.min(family.order, unique.indexOf(id));
    families.set(key, family);
  }
  return [...families.values()]
    .sort((first, second) => first.order - second.order)
    .map(({ order: _order, ...family }) => ({ ...family, label: labels[family.id] ?? humanize(family.id) }));
}

export interface SchemeChoices {
  /** True when themes are picked as families: the app's families, or derived ones that reach every allowed theme. */
  readonly paired: boolean;
  /** The families users can pick: allowed by the policy, one per distinct choice. */
  readonly families: readonly AppearanceSchemeFamily[];
  /** Every family, including ones the policy does not allow, for naming themes. */
  readonly all: readonly AppearanceSchemeFamily[];
  /** The light themes offered, when users may change the light theme. */
  readonly light?: readonly string[];
  /** The dark themes offered, when users may change the dark theme. */
  readonly dark?: readonly string[];
}

// The themes a scheme axis offers. A rule left open allows every registered theme, dark ones for light mode
// included; there only themes of the axis's own side are offered, plus the rule's default. Options a product lists
// are all offered, unless the list is every registered theme, which a policy cannot tell from an open rule.
function offeredThemes(
  policy: AppearancePolicy,
  open: AppearancePolicy,
  registry: AppearanceProfileRegistry,
  axis: 'scheme.light' | 'scheme.dark',
): readonly string[] | undefined {
  const rule = policy.axes[axis];
  if (rule.mode !== 'editable') return undefined;
  const registered = open.axes[axis];
  const isOpen = registered.mode === 'editable' && registered.options.length === rule.options.length &&
    registered.options.every((id) => rule.options.includes(id));
  if (!isOpen) return rule.options;
  const side = axis === 'scheme.light' ? 'light' : 'dark';
  // The theme a reset lands on stays offered, so the picker can always show it.
  const reset = resolveAppearance(policy, undefined, registryDefaults(registry)).value.scheme[side];
  const own = rule.options.filter((id) => themeSide(registry, id) === side || id === rule.default || id === reset);
  return own.length > 0 ? own : rule.options;
}

/** The families users can pick under the policy, and whether picking families reaches every allowed theme. */
export function schemeChoices(
  policy: AppearancePolicy,
  registry: AppearanceProfileRegistry,
  families: readonly AppearanceSchemeFamily[] | undefined,
  labels: Readonly<Record<string, string>> = DEFAULT_APPEARANCE_SETTINGS_LABELS.families,
): SchemeChoices {
  const open = definePolicy({}, registry);
  const light = offeredThemes(policy, open, registry, 'scheme.light');
  const dark = offeredThemes(policy, open, registry, 'scheme.dark');
  if (!light && !dark) return { paired: false, families: [], all: [] };
  // The app's families are checked against everything the policy allows; derived ones against the offered themes.
  const allowedLight = families ? editableOptions<string>(policy, 'scheme.light') : light;
  const allowedDark = families ? editableOptions<string>(policy, 'scheme.dark') : dark;
  const all = families ?? deriveSchemeFamilies(registry, [...(light ?? []), ...(dark ?? [])], labels);
  const seen = new Set<string>();
  const offered = all.filter((family) => {
    if (allowedLight && (family.light === undefined || !allowedLight.includes(family.light))) return false;
    if (allowedDark && (family.dark === undefined || !allowedDark.includes(family.dark))) return false;
    // Two families that differ only on a side users cannot change would save the same choice.
    const choice = JSON.stringify([allowedLight ? family.light : null, allowedDark ? family.dark : null]);
    if (seen.has(choice)) return false;
    seen.add(choice);
    return true;
  });
  const covers = (options: readonly string[] | undefined, side: 'light' | 'dark') =>
    !options || options.every((id) => offered.some((family) => family[side] === id));
  // Families the app names are the pairs it offers; derived families must reach every offered theme.
  // Families the app names are the only pairs users get, so they are always paired. Derived families must reach every
  // offered theme and include the pair a reset lands on, or reset would leave the paired picker with nothing checked.
  const reset = resolveAppearance(policy, undefined, registryDefaults(registry)).value;
  const resetShown = () => offered.some((family) =>
    (!light || family.light === reset.scheme.light) && (!dark || family.dark === reset.scheme.dark));
  // An app that names its families offers only those pairs: when the policy leaves none of them, there is no choice.
  if (families !== undefined && offered.length === 0) return { paired: false, families: [], all };
  const paired = offered.length > 0 &&
    (families !== undefined || (covers(light, 'light') && covers(dark, 'dark') && resetShown()));
  return { paired, families: offered, all, light, dark };
}

/** A theme's name: the family it belongs to, so separate light and dark pickers read like the paired one. */
export function themeLabel(choices: SchemeChoices, id: string): string {
  return choices.all.find((family) => family.light === id || family.dark === id)?.label ?? humanize(id);
}

/** The family whose editable sides match the appearance, if one does. */
export function selectedFamily(choices: SchemeChoices, value: AppearanceValue): AppearanceSchemeFamily | undefined {
  return choices.families.find((family) =>
    (!choices.light || family.light === value.scheme.light) && (!choices.dark || family.dark === value.scheme.dark));
}

export interface ThemePreview {
  readonly swatches: readonly string[];
}

const SWATCH_VARS = [
  '--uifn-color-surface-canvas',
  '--uifn-color-surface-raised',
  '--uifn-color-text-primary',
  '--uifn-color-accent-solid',
] as const;

/** Swatch colours for each theme id, read from the theme's resolved tokens. */
export function themePreviews(registry: AppearanceProfileRegistry, ids: readonly string[]): Map<string, ThemePreview> {
  const previews = new Map<string, ThemePreview>();
  for (const id of new Set(ids)) {
    const controller = createAppearance({ themes: registry.themes, scheme: { mode: 'light', light: id, dark: id } });
    try {
      const { vars } = controller.getSnapshot();
      previews.set(id, { swatches: SWATCH_VARS.map((name) => vars[name]).filter((value): value is string => typeof value === 'string') });
    } finally {
      controller.destroy();
    }
  }
  return previews;
}

/** The radius variables of each shape id, for drawing a preview of it. */
export function shapePreviews(registry: AppearanceProfileRegistry, ids: readonly string[]): Map<string, string> {
  const previews = new Map<string, string>();
  for (const id of new Set(ids)) {
    const controller = createAppearance({ shapes: registry.shapes, shape: id });
    try {
      const { vars } = controller.getSnapshot();
      previews.set(id, [
        `--uifn-settings-preview-radius: ${vars['--uifn-shape-panel-radius']}`,
        `--uifn-settings-preview-control-radius: ${vars['--uifn-shape-control-radius']}`,
      ].join('; '));
    } finally {
      controller.destroy();
    }
  }
  return previews;
}

import {
  FIRST_PARTY_THEMES,
  createAppearance,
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
  reset: string;
  /** Shown when the policy fixes every setting this screen offers. */
  empty: string;
}

export const DEFAULT_APPEARANCE_SETTINGS_LABELS: Readonly<AppearanceSettingsLabels> = Object.freeze({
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
  reset: 'Reset to defaults',
  empty: 'These appearance settings are managed for you.',
});

/** The axes this screen offers, in display order. Direction and contrast are not user appearance choices here. */
export const SETTINGS_AXES = Object.freeze([
  'scheme.mode', 'scheme.light', 'scheme.dark', 'shape', 'typeface', 'size', 'density',
] as const satisfies readonly AppearanceAxis[]);

// Labels for the first-party theme families; product families are named from their ids or by the app.
const FIRST_PARTY_FAMILY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  uifn: 'Standard',
  'uifn-high-contrast': 'High contrast',
});

export function humanize(id: string): string {
  const words = id.split(/[-_\s]+/).filter(Boolean).join(' ');
  return words ? words[0].toLocaleUpperCase() + words.slice(1) : id;
}

/** The appearance the registry starts from before any policy applies: its configured defaults. */
export function registryDefaults(registry: AppearanceProfileRegistry = {}): AppearanceValue {
  return parseAppearance('{}', registry).appearance;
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

// Copies the known choices of a saved appearance (possibly read back from storage) without keeping references to it.
function copySaved(saved: SavedAppearance | undefined): MutableSaved {
  const copy: MutableSaved = {};
  if (saved === null || typeof saved !== 'object') return copy;
  const scheme = saved.scheme;
  if (scheme !== null && typeof scheme === 'object') {
    const next: Record<string, unknown> = {};
    for (const key of ['mode', 'light', 'dark'] as const) if (scheme[key] !== undefined) next[key] = scheme[key];
    copy.scheme = next;
  }
  for (const key of ['shape', 'typeface', 'size', 'density', 'direction', 'contrast'] as const) {
    if (saved[key] !== undefined) (copy as Record<string, unknown>)[key] = saved[key];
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

/** Groups theme ids into families by their id without a `-light` or `-dark` suffix. */
export function deriveSchemeFamilies(registry: AppearanceProfileRegistry, ids: readonly string[]): AppearanceSchemeFamily[] {
  const families = new Map<string, { id: string; light?: string; dark?: string }>();
  for (const id of ids) {
    const side = themeSide(registry, id);
    const stem = id.replace(/-(light|dark)$/, '');
    // A second theme for the same side of a stem gets a family of its own.
    const key = families.get(stem)?.[side] !== undefined && families.get(stem)?.[side] !== id ? id : stem;
    const family = families.get(key) ?? { id: key };
    family[side] ??= id;
    families.set(key, family);
  }
  return [...families.values()].map((family) => ({ ...family, label: FIRST_PARTY_FAMILY_LABELS[family.id] ?? humanize(family.id) }));
}

export interface SchemeChoices {
  /** True when themes are picked as families: the app's families, or derived ones that reach every allowed theme. */
  readonly paired: boolean;
  /** The families whose themes the policy allows. */
  readonly families: readonly AppearanceSchemeFamily[];
  /** Every family, including ones the policy does not allow, for naming themes. */
  readonly all: readonly AppearanceSchemeFamily[];
  readonly light?: readonly string[];
  readonly dark?: readonly string[];
}

// An axis's options of its own side: a policy that leaves an axis open allows every registered theme on it, dark
// ones for light mode included, which a settings screen does not offer. Options of the other side only are kept.
function sideOptions(registry: AppearanceProfileRegistry, options: readonly string[] | undefined, side: 'light' | 'dark') {
  if (!options) return undefined;
  const own = options.filter((id) => themeSide(registry, id) === side);
  return own.length > 0 ? own : options;
}

/** The families users can pick under the policy, and whether picking families reaches every allowed theme. */
export function schemeChoices(
  policy: AppearancePolicy,
  registry: AppearanceProfileRegistry,
  families: readonly AppearanceSchemeFamily[] | undefined,
): SchemeChoices {
  const light = sideOptions(registry, editableOptions<string>(policy, 'scheme.light'), 'light');
  const dark = sideOptions(registry, editableOptions<string>(policy, 'scheme.dark'), 'dark');
  if (!light && !dark) return { paired: false, families: [], all: [] };
  const all = families ?? deriveSchemeFamilies(registry, [...new Set([...(light ?? []), ...(dark ?? [])])]);
  const offered = all.filter((family) =>
    (!light || (family.light !== undefined && light.includes(family.light))) &&
    (!dark || (family.dark !== undefined && dark.includes(family.dark))));
  const covers = (options: readonly string[] | undefined, side: 'light' | 'dark') =>
    !options || options.every((id) => offered.some((family) => family[side] === id));
  // Families the app names are the pairs it offers; derived families must reach every allowed theme.
  const paired = offered.length > 0 && (families !== undefined || (covers(light, 'light') && covers(dark, 'dark')));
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

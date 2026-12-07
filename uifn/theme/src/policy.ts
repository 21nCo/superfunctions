import {
  APPEARANCE_SIZES,
  type AppearanceContrast,
  type AppearanceFallback,
  type AppearanceScheme,
  type AppearanceSize,
  type AppearanceValue,
  type CreateAppearanceOptions,
} from './appearance';
import { createAppearanceRegistry } from './appearance-registry';
import type { ThemeDensity, ThemeDirection, ThemePreference } from './preferences';

/** Every appearance setting a product policy can fix or open to users, in settings-screen order. */
export const APPEARANCE_AXES = Object.freeze([
  'scheme.mode',
  'scheme.light',
  'scheme.dark',
  'shape',
  'typeface',
  'size',
  'density',
  'direction',
  'contrast',
] as const satisfies readonly AppearanceFallback['axis'][]);
export type AppearanceAxis = (typeof APPEARANCE_AXES)[number];

export interface AppearanceAxisValues {
  'scheme.mode': ThemePreference;
  'scheme.light': string;
  'scheme.dark': string;
  shape: string;
  typeface: string;
  size: AppearanceSize;
  density: ThemeDensity;
  direction: ThemeDirection;
  contrast: AppearanceContrast;
}

export type AppearanceAxisRule<T> =
  | { readonly mode: 'fixed'; readonly value: T }
  /** `options` defaults to every registered option; `default` must be one of them. */
  | { readonly mode: 'editable'; readonly options?: readonly T[]; readonly default?: T };

export type AppearancePolicyInput = {
  readonly [Axis in Exclude<AppearanceAxis, 'typeface'>]?: AppearanceAxisRule<AppearanceAxisValues[Axis]>;
} & {
  /** `{ mode: 'fixed', value: undefined }` sets no typeface (createAppearance then uses `defaults.typeface`, or the product font) and hides the setting. */
  readonly typeface?: { readonly mode: 'fixed'; readonly value: string | undefined } | Extract<AppearanceAxisRule<string>, { mode: 'editable' }>;
};

/** The registries the policy's values and options are checked against: the same ones passed to createAppearance. */
export type AppearancePolicyRegistry = Pick<CreateAppearanceOptions, 'themes' | 'shapes' | 'typefaces'>;

/** Brands a policy made by definePolicy. Symbol.for, so the ESM and CommonJS builds agree on it. */
export const APPEARANCE_POLICY: unique symbol = Symbol.for('@uifn/theme/appearance-policy');

// Policies made by definePolicy, by identity, shared through globalThis by the ESM and CommonJS builds, so a policy
// made by one is accepted by the other while a copy (which could carry edited, unvalidated rules) is refused.
const DEFINED_POLICIES_KEY = Symbol.for('@uifn/theme/appearance-policies');
const definedPolicies = sharedPolicySet();

function sharedPolicySet(): WeakSet<object> {
  const scope = globalThis as Record<symbol, unknown>;
  try {
    const existing = scope[DEFINED_POLICIES_KEY];
    if (existing instanceof WeakSet) return existing as WeakSet<object>;
    const created = new WeakSet<object>();
    Object.defineProperty(scope, DEFINED_POLICIES_KEY, { value: created });
    return created;
  } catch {
    // A frozen or non-extensible globalThis: policies still work, only within this build.
    return new WeakSet<object>();
  }
}

export type AppearancePolicyRule<T> =
  | { readonly mode: 'fixed'; readonly value: T }
  | { readonly mode: 'editable'; readonly options: readonly T[]; readonly default?: T };

export interface AppearancePolicy {
  readonly [APPEARANCE_POLICY]: true;
  readonly axes: {
    readonly [Axis in Exclude<AppearanceAxis, 'typeface'>]: AppearancePolicyRule<AppearanceAxisValues[Axis]>;
  } & {
    /** Fixed to undefined sets no typeface (createAppearance's default applies); editable options are registered typeface ids. */
    readonly typeface: { readonly mode: 'fixed'; readonly value: string | undefined } | Extract<AppearancePolicyRule<string>, { mode: 'editable' }>;
  };
}

/** The shape of a saved appearance. resolveAppearance accepts any value read back from storage and checks it. */
export interface SavedAppearance {
  readonly scheme?: Partial<AppearanceScheme>;
  readonly shape?: string;
  readonly typeface?: string;
  readonly size?: AppearanceSize;
  readonly density?: ThemeDensity;
  readonly direction?: ThemeDirection;
  readonly contrast?: AppearanceContrast;
}

export interface AppearancePolicyFallback extends AppearanceFallback {
  /** `fixed`: the policy fixes the axis to another value. `not-allowed`: the value is not one of the axis's options. */
  readonly reason: 'fixed' | 'not-allowed';
}

export interface AppearancePolicyResolution {
  readonly value: AppearanceValue;
  readonly fallbacks: readonly AppearancePolicyFallback[];
}

export class AppearancePolicyError extends Error {
  readonly code = 'UIFN_APPEARANCE_POLICY_INVALID';
  constructor(readonly axis: string, detail: string) {
    super(`UIFN_APPEARANCE_POLICY_INVALID: ${axis}: ${detail}`);
    this.name = 'AppearancePolicyError';
  }
}

const BUILT_IN_OPTIONS = {
  'scheme.mode': ['light', 'dark', 'system'],
  size: APPEARANCE_SIZES,
  density: ['compact', 'comfortable', 'spacious'],
  direction: ['ltr', 'rtl'],
  contrast: ['standard', 'more'],
} as const;

// Labels untrusted values without inspecting objects or functions, which could throw (revoked proxies, getters).
function text(value: unknown): string {
  if (typeof value === 'function') return '[function]';
  return value !== null && typeof value === 'object' ? '[object]' : String(value);
}

function label(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : text(value);
}

function registeredOptions(registry: AppearancePolicyRegistry | undefined): Record<AppearanceAxis, readonly unknown[]> {
  const { themes, shapes, typefaces } = createAppearanceRegistry(registry);
  return {
    ...BUILT_IN_OPTIONS,
    'scheme.light': [...themes.keys()],
    'scheme.dark': [...themes.keys()],
    shape: [...shapes.keys()],
    typeface: [...typefaces.keys()],
  };
}

function defineRule(axis: AppearanceAxis, rule: unknown, registered: readonly unknown[]): AppearancePolicyRule<unknown> {
  // With no typefaces registered there is nothing to pick, so no typeface is set and the setting is hidden.
  if (rule === undefined && axis === 'typeface' && registered.length === 0) return Object.freeze({ mode: 'fixed', value: undefined });
  if (rule === undefined) return Object.freeze({ mode: 'editable', options: Object.freeze([...registered]) });
  if (rule === null || typeof rule !== 'object') throw new AppearancePolicyError(axis, 'a rule must be an object');
  const { mode } = rule as { mode?: unknown };
  if (mode === 'fixed') {
    if (!Object.hasOwn(rule, 'value')) throw new AppearancePolicyError(axis, 'a fixed rule needs a value');
    const { value } = rule as { value: unknown };
    if (!registered.includes(value) && !(axis === 'typeface' && value === undefined)) throw new AppearancePolicyError(axis, `the fixed value ${label(value)} is not a registered option`);
    return Object.freeze({ mode, value });
  }
  if (mode !== 'editable') throw new AppearancePolicyError(axis, `the mode ${label(mode)} is not "fixed" or "editable"`);
  const { options: requested, default: fallback } = rule as { options?: unknown; default?: unknown };
  if (requested !== undefined && !Array.isArray(requested)) throw new AppearancePolicyError(axis, 'options must be an array');
  const options = requested === undefined ? [...registered] : [...requested];
  if (options.length === 0) throw new AppearancePolicyError(axis, 'an editable rule needs at least one option');
  for (const [index, option] of options.entries()) {
    if (!registered.includes(option)) throw new AppearancePolicyError(axis, `the option ${label(option)} is not registered`);
    if (options.indexOf(option) !== index) throw new AppearancePolicyError(axis, `the option ${label(option)} is listed twice`);
  }
  if (fallback !== undefined && !options.includes(fallback)) {
    throw new AppearancePolicyError(axis, `the default ${label(fallback)} is not one of the options`);
  }
  return Object.freeze({ mode, options: Object.freeze(options), ...(fallback === undefined ? {} : { default: fallback }) });
}

/**
 * Validate a product's appearance policy against the registered themes, shapes and typefaces (the same
 * registries passed to createAppearance). An axis with no rule is editable with every registered option.
 * Throws AppearancePolicyError (`UIFN_APPEARANCE_POLICY_INVALID`) naming the axis at fault.
 */
export function definePolicy(input: AppearancePolicyInput = {}, registry?: AppearancePolicyRegistry): AppearancePolicy {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new AppearancePolicyError('policy', 'a policy must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!(APPEARANCE_AXES as readonly string[]).includes(key)) throw new AppearancePolicyError(key, 'not an appearance axis');
  }
  const registered = registeredOptions(registry);
  const axes = Object.fromEntries(APPEARANCE_AXES.map((axis) => [
    axis,
    defineRule(axis, (input as Record<string, unknown>)[axis], registered[axis]),
  ]));
  const policy = { axes: Object.freeze(axes) };
  Object.defineProperty(policy, APPEARANCE_POLICY, { value: true });
  definedPolicies.add(Object.freeze(policy));
  return policy as unknown as AppearancePolicy;
}

function assertPolicy(policy: AppearancePolicy) {
  if (policy === null || typeof policy !== 'object' || !definedPolicies.has(policy)) {
    throw new AppearancePolicyError('policy', 'create the policy with definePolicy()');
  }
}

/** The axes users may change under this policy, in settings-screen order. */
export function editableAxes(policy: AppearancePolicy): readonly AppearanceAxis[] {
  assertPolicy(policy);
  return Object.freeze(APPEARANCE_AXES.filter((axis) => policy.axes[axis].mode === 'editable'));
}

// Reads only own data properties: ordinary getters are skipped, and errors thrown by proxy traps are caught.
function ownData(source: unknown, key: string): unknown {
  if (source === null || typeof source !== 'object') return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function savedValue(saved: unknown, axis: AppearanceAxis): unknown {
  return axis.startsWith('scheme.') ? ownData(ownData(saved, 'scheme'), axis.slice(7)) : ownData(saved, axis);
}

function systemValue(system: AppearanceValue, axis: AppearanceAxis): unknown {
  return axis.startsWith('scheme.') ? system.scheme[axis.slice(7) as keyof AppearanceScheme] : system[axis as Exclude<AppearanceAxis, `scheme.${string}`>];
}

/**
 * The effective appearance for a product: fixed axes always take the policy's value; an editable axis takes the
 * saved value when it is one of the options, otherwise the policy default, then the system value when it is an
 * option (an unset system typeface always counts), then the first option. A saved value that is overridden or not allowed is reported in `fallbacks`.
 * The saved appearance is never rewritten, so a later, looser policy restores the user's choice.
 */
export function resolveAppearance(
  policy: AppearancePolicy,
  saved: SavedAppearance | unknown,
  system: AppearanceValue,
): AppearancePolicyResolution {
  assertPolicy(policy);
  const fallbacks: AppearancePolicyFallback[] = [];
  const resolved = {} as Record<AppearanceAxis, unknown>;
  for (const axis of APPEARANCE_AXES) {
    const rule = policy.axes[axis] as AppearancePolicyRule<unknown>;
    const requested = savedValue(saved, axis);
    let value: unknown;
    if (rule.mode === 'fixed') {
      value = rule.value;
      if (requested !== undefined && requested !== value) {
        fallbacks.push(Object.freeze({ axis, requested: text(requested), resolved: value === undefined ? null : text(value), reason: 'fixed' }));
      }
    } else if (requested !== undefined && rule.options.includes(requested)) {
      value = requested;
    } else {
      const current = systemValue(system, axis);
      // An unset typeface (createAppearance's default typeface) is allowed by every typeface policy.
      const keep = rule.options.includes(current) || (axis === 'typeface' && current === undefined);
      value = rule.default ?? (keep ? current : rule.options[0]);
      if (requested !== undefined) {
        fallbacks.push(Object.freeze({ axis, requested: text(requested), resolved: value === undefined ? null : text(value), reason: 'not-allowed' }));
      }
    }
    resolved[axis] = value;
  }
  const value: AppearanceValue = Object.freeze({
    scheme: Object.freeze({
      mode: resolved['scheme.mode'] as ThemePreference,
      light: resolved['scheme.light'] as string,
      dark: resolved['scheme.dark'] as string,
    }),
    shape: resolved.shape as string,
    typeface: resolved.typeface as string | undefined,
    size: resolved.size as AppearanceSize,
    density: resolved.density as ThemeDensity,
    direction: resolved.direction as ThemeDirection,
    contrast: resolved.contrast as AppearanceContrast,
  });
  return Object.freeze({ value, fallbacks: Object.freeze(fallbacks) });
}

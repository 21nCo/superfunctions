// Internal: not exported from the package entry, so the built-in registries cannot be changed by consumers.
import type { AppearanceShape, AppearanceTheme, AppearanceValue, CreateAppearanceOptions } from './appearance';
import { FIRST_PARTY_THEMES } from './provider';

const FIRST_PARTY_APPEARANCE_THEMES: Readonly<Record<string, Readonly<AppearanceTheme>>> = Object.freeze({
  'uifn-light': { theme: FIRST_PARTY_THEMES['uifn-light'], highContrast: FIRST_PARTY_THEMES['uifn-high-contrast-light'] },
  'uifn-dark': { theme: FIRST_PARTY_THEMES['uifn-dark'], highContrast: FIRST_PARTY_THEMES['uifn-high-contrast-dark'] },
  'uifn-high-contrast-light': { theme: FIRST_PARTY_THEMES['uifn-high-contrast-light'] },
  'uifn-high-contrast-dark': { theme: FIRST_PARTY_THEMES['uifn-high-contrast-dark'] },
});

const SHAPES: Readonly<Record<string, Readonly<AppearanceShape>>> = Object.freeze({
  square: Object.freeze({
    '--uifn-shape-control-radius': '0',
    '--uifn-shape-panel-radius': '0',
    '--uifn-shape-tab-radius': '0',
    '--uifn-shape-shell-gap': 'var(--uifn-space-2, .5rem)',
  }),
  soft: Object.freeze({
    '--uifn-shape-control-radius': 'var(--uifn-radius-md)',
    '--uifn-shape-panel-radius': 'var(--uifn-radius-lg)',
    '--uifn-shape-tab-radius': 'var(--uifn-radius-sm)',
    '--uifn-shape-shell-gap': 'var(--uifn-space-3, .75rem)',
  }),
  round: Object.freeze({
    '--uifn-shape-control-radius': 'var(--uifn-radius-full)',
    '--uifn-shape-panel-radius': 'var(--uifn-radius-xl)',
    '--uifn-shape-tab-radius': 'var(--uifn-radius-full)',
    '--uifn-shape-shell-gap': 'var(--uifn-space-4, 1rem)',
  }),
});

export type AppearanceRegistryOptions = Pick<CreateAppearanceOptions, 'themes' | 'shapes' | 'typefaces'>;

/** The themes, shapes and typefaces an appearance can select: the first-party ones plus the product's own. */
export function createAppearanceRegistry(options: AppearanceRegistryOptions = {}) {
  return {
    themes: new Map(Object.entries({ ...FIRST_PARTY_APPEARANCE_THEMES, ...options.themes })),
    shapes: new Map(Object.entries({ ...SHAPES, ...options.shapes })),
    typefaces: new Map(options.typefaces?.map((typeface) => [typeface.id, typeface])),
  };
}

function registeredId(registry: ReadonlyMap<string, unknown>, id: string | undefined): string | undefined {
  return id !== undefined && registry.has(id) ? id : undefined;
}

export function appearanceDefaults(
  { themes, shapes, typefaces }: ReturnType<typeof createAppearanceRegistry>,
  configured?: CreateAppearanceOptions['defaults'],
): AppearanceValue {
  return {
    scheme: {
      mode: 'system',
      light: registeredId(themes, configured?.scheme?.light) ?? 'uifn-light',
      dark: registeredId(themes, configured?.scheme?.dark) ?? 'uifn-dark',
    },
    shape: registeredId(shapes, configured?.shape) ?? 'soft',
    typeface: registeredId(typefaces, configured?.typeface),
    size: 1,
    density: 'comfortable',
    direction: 'ltr',
    contrast: 'standard',
  };
}

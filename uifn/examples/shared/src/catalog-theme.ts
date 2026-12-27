import { createAppearance, getTheme, themeToVars, type FirstPartyThemeName } from '@uifn/theme';
import { WORKBENCH_APPEARANCE_REGISTRY, createWorkbenchAppearanceStore, schemeOnlyPolicy } from './workbench-appearance.js';

const CATALOG_THEME_NAMES = {
  light: 'uifn-light',
  dark: 'uifn-dark',
  'high-contrast-light': 'uifn-high-contrast-light',
  'high-contrast-dark': 'uifn-high-contrast-dark',
} as const satisfies Record<string, FirstPartyThemeName>;

function registeredTheme(theme: string): FirstPartyThemeName {
  return Object.hasOwn(CATALOG_THEME_NAMES, theme)
    ? CATALOG_THEME_NAMES[theme as keyof typeof CATALOG_THEME_NAMES]
    : 'uifn-light';
}

/** Public theme values used by the catalog and by clean-room consumer fixtures. */
export function catalogThemeStyle(theme: string): Record<`--uifn-${string}`, string> {
  return themeToVars(getTheme(registeredTheme(theme)));
}

/** The catalog's own name for a registered theme. */
export function catalogThemeName(registered: string): string {
  return Object.entries(CATALOG_THEME_NAMES).find(([, name]) => name === registered)?.[0] ?? 'light';
}

/**
 * The catalog theme of the saved appearance, or undefined while nothing has been saved. It is the theme the boot script
 * applied, read from the store because the attribute on the page does not follow later choices.
 */
export function savedCatalogTheme(): string | undefined {
  const saved = createWorkbenchAppearanceStore().load();
  if (!saved) return undefined;
  const controller = createAppearance({ ...WORKBENCH_APPEARANCE_REGISTRY, ...saved, environment: window });
  const { name } = controller.getSnapshot().theme;
  controller.destroy();
  return catalogThemeName(name);
}

/** Saves the catalog's light or dark theme as the colour scheme, and leaves every other saved choice as it is. */
export function saveCatalogTheme(theme: 'light' | 'dark'): boolean {
  const store = createWorkbenchAppearanceStore(undefined, {}, schemeOnlyPolicy(undefined, {}));
  const saved = store.load();
  return store.save({ ...saved, scheme: { ...saved?.scheme, mode: theme, [theme]: CATALOG_THEME_NAMES[theme] } });
}

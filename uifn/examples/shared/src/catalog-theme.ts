import { createAppearance, getTheme, themeToVars, type FirstPartyThemeName, type SavedAppearance } from '@uifn/theme';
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

/** The catalog theme these choices show: the palette saved for the light or dark side that is on. */
function shownTheme(appearance: SavedAppearance): string {
  const controller = createAppearance({ ...WORKBENCH_APPEARANCE_REGISTRY, ...appearance, environment: window });
  const { name } = controller.getSnapshot().theme;
  controller.destroy();
  return catalogThemeName(name);
}

/**
 * The catalog theme of the saved appearance, or undefined while there is no readable one. It is the theme the boot
 * script applied, read from the store because the attribute on the page does not follow later choices.
 */
export function savedCatalogTheme(): string | undefined {
  const saved = createWorkbenchAppearanceStore().active();
  return saved && shownTheme(saved);
}

/**
 * Saves light or dark as the colour scheme's mode and leaves every other saved choice, the two palettes included, as
 * it is. Returns the catalog theme to show, also when it could not be stored.
 */
export function saveCatalogMode(mode: 'light' | 'dark'): string {
  const store = createWorkbenchAppearanceStore(undefined, {}, schemeOnlyPolicy(undefined, {}));
  const saved = store.load();
  const next: SavedAppearance = { ...saved, scheme: { ...saved?.scheme, mode } };
  store.save(next);
  return shownTheme(next);
}

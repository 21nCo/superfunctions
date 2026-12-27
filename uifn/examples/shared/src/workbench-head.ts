import { appearanceBootScript, definePolicy, getTheme, themeToVars } from '@uifn/theme';
import { WORKBENCH_APPEARANCE_REGISTRY } from './workbench-appearance.js';

/**
 * The inline script that applies the saved workbench appearance to `<html>` before anything paints. It reads only the
 * saved appearance: a page opened with `?theme=` starts in the saved theme and turns to the asked one when the app runs.
 */
export function workbenchBootScript(): string {
  return appearanceBootScript({
    ...WORKBENCH_APPEARANCE_REGISTRY,
    policy: definePolicy({}, WORKBENCH_APPEARANCE_REGISTRY),
  });
}

/**
 * The inline first-paint rules for the dark themes the boot script can set. They also set the canvas colours of the
 * catalog stylesheet, which knows only its own theme names and would paint the body light until the app has started.
 */
export function workbenchFirstPaintCss(): string {
  return (['uifn-dark', 'uifn-high-contrast-dark'] as const).map((name) => {
    const canvas = themeToVars(getTheme(name))['--uifn-color-surface-canvas'];
    return `html[data-uifn-theme="${name}"]{color-scheme:dark;background:${canvas};--catalog-bg:${canvas};--uifn-wb-canvas:${canvas}}`;
  }).join('');
}

const BOOT_ONLY_ATTRIBUTES = ['data-uifn-shape', 'data-uifn-typeface', 'data-uifn-size', 'data-uifn-density', 'dir'];

/**
 * Takes over `<html>` from the boot script: it follows the page's catalog theme, and the page's own elements carry the
 * other choices. A page that started without a theme on `<html>` keeps it that way.
 */
export function syncRootTheme(theme: string): void {
  const root = document.documentElement;
  if (!root.hasAttribute('data-uifn-theme')) return;
  for (const name of BOOT_ONLY_ATTRIBUTES) root.removeAttribute(name);
  root.setAttribute('data-uifn-theme', theme);
}
